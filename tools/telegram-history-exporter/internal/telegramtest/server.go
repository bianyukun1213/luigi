// Package telegramtest provides a local, scripted Telegram server for the
// exporter's command tests. It uses only synthetic accounts and credentials.
package telegramtest

import (
	"context"
	"encoding/hex"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/gotd/td/tdsync"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
	"github.com/gotd/td/tgtest"
	"github.com/gotd/td/tgtest/cluster"
	"github.com/gotd/td/transport"
)

const (
	DefaultAPIID   = 12345678
	DefaultAPIHash = "fake-api-hash-not-a-credential"
	DefaultPhone   = "+15550001234"
	DefaultCode    = "24680"
)

// Options configures the synthetic Telegram exporter account.
type Options struct {
	APIID   int
	APIHash string
	Phone   string
	Code    string
	// Password enables Telegram two-factor authentication when non-empty.
	Password string
}

// Server is a loopback Telegram test server with one synthetic user.
type Server struct {
	t       testing.TB
	ctx     context.Context
	cluster *cluster.Cluster
	apiID   int
	apiHash string
	phone   string
	code    string
	user    *tg.User

	mu               sync.Mutex
	calls            map[string]int
	authorized       bool
	twoFactor        bool
	passwordVerified bool
	qrIssued         bool
	qrAccepted       bool
	logoutErr        *tgerr.Error

	history          *HistoryConfig
	dialogs          *DialogConfig
	faults           map[string][]*tgerr.Error
	persistentFaults map[string]*tgerr.Error
	methodLog        []string
	requests         []RequestRecord
	onRequest        func(method string)
}

// NewServer starts a local Telegram server for one test.
func NewServer(t testing.TB, opts Options) *Server {
	t.Helper()
	if opts.APIID == 0 {
		opts.APIID = DefaultAPIID
	}
	if opts.APIHash == "" {
		opts.APIHash = DefaultAPIHash
	}
	if opts.Phone == "" {
		opts.Phone = DefaultPhone
	}
	if opts.Code == "" {
		opts.Code = DefaultCode
	}

	ctx, cancel := context.WithCancel(context.Background())
	c := cluster.NewCluster(cluster.Options{Protocol: transport.Intermediate})
	s := &Server{
		t:                t,
		ctx:              ctx,
		apiID:            opts.APIID,
		apiHash:          opts.APIHash,
		phone:            opts.Phone,
		code:             opts.Code,
		twoFactor:        opts.Password != "",
		calls:            map[string]int{},
		faults:           map[string][]*tgerr.Error{},
		persistentFaults: map[string]*tgerr.Error{},
	}
	s.user = &tg.User{
		ID:         424242,
		AccessHash: 777,
		FirstName:  "Fake",
		LastName:   "Exporter",
		Username:   "fake_exporter",
		Self:       true,
	}
	s.user.SetFlags()
	s.register(c.Common())
	s.registerHistory(c.Common())
	s.registerDialogs(c.Common())
	s.registerAvatars(c.Common())
	c.Dispatch(2, "dc")

	g := tdsync.NewCancellableGroup(ctx)
	g.Go(c.Up)
	t.Cleanup(func() {
		cancel()
		if err := g.Wait(); err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("telegram test cluster: %v", err)
		}
	})
	select {
	case <-c.Ready():
	case <-ctx.Done():
		t.Fatal("telegram test cluster stopped before becoming ready")
	case <-time.After(30 * time.Second):
		t.Fatal("telegram test cluster did not become ready")
	}
	s.cluster = c
	return s
}

// TelegramOptions returns client transport options pointing at this server.
func (s *Server) TelegramOptions() telegram.Options {
	return telegram.Options{
		PublicKeys: s.cluster.Keys(),
		Resolver:   s.cluster.Resolver(),
		DCList:     s.cluster.List(),
		DC:         2,
	}
}

// Count returns how many times a logical Telegram method was called.
func (s *Server) Count(method string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls[method]
}

// Authorized reports whether the synthetic account currently has a login.
func (s *Server) Authorized() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.authorized
}

// SetLogoutError makes the next and later auth.logOut calls fail with err.
func (s *Server) SetLogoutError(err *tgerr.Error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.logoutErr = err
}

func (s *Server) register(d *tgtest.Dispatcher) {
	handle := func(id uint32, name string, fn func(*tgtest.Server, *tgtest.Request) error) {
		d.HandleFunc(id, func(server *tgtest.Server, req *tgtest.Request) error {
			return s.dispatch(name, server, req, fn)
		})
	}

	handle(tg.UsersGetUsersRequestTypeID, "users.getUsers", func(server *tgtest.Server, req *tgtest.Request) error {
		s.mu.Lock()
		authorized := s.authorized
		user := s.user
		s.mu.Unlock()
		if !authorized {
			return server.SendErr(req, tgerr.New(401, "AUTH_KEY_UNREGISTERED"))
		}
		var r tg.UsersGetUsersRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		cfg := s.historyConfig()
		result := make([]tg.UserClass, 0, len(r.ID))
		for _, raw := range r.ID {
			switch input := raw.(type) {
			case *tg.InputUserSelf:
				result = append(result, user)
			case *tg.InputUser:
				if input == nil || input.UserID <= 0 {
					continue
				}
				if input.UserID == user.ID {
					result = append(result, user)
					continue
				}
				s.recordRequest(RequestRecord{Method: "users.getUsers", UserID: input.UserID})
				if cfg == nil {
					continue
				}
				if err := cfg.FreshUserErrors[input.UserID]; err != nil {
					return server.SendErr(req, err)
				}
				if resolved := lookupFreshUser(cfg.FreshUsers, cfg.Users, input.UserID); resolved != nil {
					result = append(result, resolved)
				}
			}
		}
		// Preserve the historical response for callers that send no ids.
		if len(r.ID) == 0 {
			result = append(result, user)
		}
		return server.SendResult(req, &tg.UserClassVector{Elems: result})
	})

	handle(tg.AuthSendCodeRequestTypeID, "auth.sendCode", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.AuthSendCodeRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		if r.APIID != s.apiID || r.APIHash != s.apiHash || r.PhoneNumber != s.phone {
			return server.SendErr(req, tgerr.New(400, "PHONE_NUMBER_INVALID"))
		}
		return server.SendResult(req, &tg.AuthSentCode{
			Type:          &tg.AuthSentCodeTypeApp{Length: len(s.code)},
			PhoneCodeHash: "fake-phone-code-hash",
		})
	})

	handle(tg.AuthSignInRequestTypeID, "auth.signIn", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.AuthSignInRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		if r.PhoneNumber != s.phone {
			return server.SendErr(req, tgerr.New(400, "PHONE_NUMBER_INVALID"))
		}
		if r.PhoneCodeHash != "fake-phone-code-hash" || r.PhoneCode != s.code {
			return server.SendErr(req, tgerr.New(400, "PHONE_CODE_INVALID"))
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.twoFactor && !s.passwordVerified {
			return server.SendErr(req, tgerr.New(401, "SESSION_PASSWORD_NEEDED"))
		}
		s.authorized = true
		return server.SendResult(req, &tg.AuthAuthorization{User: s.user})
	})

	handle(tg.AuthExportLoginTokenRequestTypeID, "auth.exportLoginToken", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.AuthExportLoginTokenRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		if r.APIID != s.apiID || r.APIHash != s.apiHash {
			return server.SendErr(req, tgerr.New(400, "API_ID_INVALID"))
		}

		s.mu.Lock()
		if s.qrAccepted {
			if s.twoFactor && !s.passwordVerified {
				s.mu.Unlock()
				return server.SendErr(req, tgerr.New(401, "SESSION_PASSWORD_NEEDED"))
			}
			s.authorized = true
			user := s.user
			s.mu.Unlock()
			return server.SendResult(req, &tg.AuthLoginTokenSuccess{
				Authorization: &tg.AuthAuthorization{User: user},
			})
		}
		first := !s.qrIssued
		s.qrIssued = true
		s.mu.Unlock()
		if first {
			s.acceptQRAsync(server, req.Session)
		}
		return server.SendResult(req, &tg.AuthLoginToken{
			Token:   []byte("fake-qr-login-token"),
			Expires: int(time.Now().Add(time.Minute).Unix()),
		})
	})

	handle(tg.AccountGetPasswordRequestTypeID, "account.getPassword", func(server *tgtest.Server, req *tgtest.Request) error {
		algo := &tg.PasswordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow{
			Salt1: mustHex("4D11FB6BEC38F9D2546BB0F61E4F1C99A1BC0DB8F0D5F35B1291B37B213123D7ED48F3C6794D495B"),
			Salt2: mustHex("A1B181AAFE88188680AE32860D60BB01"),
			G:     3,
			P: mustHex("C71CAEB9C6B1C9048E6C522F70F13F73980D40238E3E21C14934D037563D930F" +
				"48198A0AA7C14058229493D22530F4DBFA336F6E0AC925139543AED44CCE7C37" +
				"20FD51F69458705AC68CD4FE6B6B13ABDC9746512969328454F18FAF8C595F64" +
				"2477FE96BB2A941D5BCD1D4AC8CC49880708FA9B378E3C4F3A9060BEE67CF9A4" +
				"A4A695811051907E162753B56B0F6B410DBA74D8A84B2A14B3144E0EF1284754" +
				"FD17ED950D5965B4B9DD46582DB1178D169C6BC465B0D6FF9CA3928FEF5B9AE4" +
				"E418FC15E83EBEA0F87FA9FF5EED70050DED2849F47BF959D956850CE929851F" +
				"0D8115F635B105EE2E4E15D04B2454BF6F4FADF034B10403119CD8E3B92FCC5B"),
		}
		pwd := &tg.AccountPassword{
			NewAlgo:       algo,
			NewSecureAlgo: &tg.SecurePasswordKdfAlgoPBKDF2HMACSHA512iter100000{},
			SRPB:          []byte{2},
			SRPID:         123,
			SecureRandom:  []byte("fake-secure-random-32-bytes....."),
		}
		pwd.SetHasPassword(true)
		pwd.SetCurrentAlgo(algo)
		return server.SendResult(req, pwd)
	})

	handle(tg.AuthCheckPasswordRequestTypeID, "auth.checkPassword", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.AuthCheckPasswordRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		proof, ok := r.Password.(*tg.InputCheckPasswordSRP)
		if !ok || len(proof.A) == 0 || len(proof.M1) == 0 || proof.SRPID == 0 {
			return server.SendErr(req, tgerr.New(400, "PASSWORD_HASH_INVALID"))
		}
		s.mu.Lock()
		s.passwordVerified = true
		s.authorized = true
		user := s.user
		s.mu.Unlock()
		return server.SendResult(req, &tg.AuthAuthorization{User: user})
	})

	handle(tg.AuthLogOutRequestTypeID, "auth.logOut", func(server *tgtest.Server, req *tgtest.Request) error {
		s.mu.Lock()
		failure := s.logoutErr
		s.mu.Unlock()
		if failure != nil {
			return server.SendErr(req, failure)
		}
		s.mu.Lock()
		s.authorized = false
		s.passwordVerified = false
		s.qrIssued = false
		s.qrAccepted = false
		s.mu.Unlock()
		return server.SendResult(req, &tg.AuthLoggedOut{})
	})
}

func (s *Server) acceptQRAsync(server *tgtest.Server, session tgtest.Session) {
	go func() {
		timer := time.NewTimer(20 * time.Millisecond)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-s.ctx.Done():
			return
		}
		s.mu.Lock()
		s.qrAccepted = true
		s.mu.Unlock()
		_ = server.SendUpdates(s.ctx, session, &tg.UpdateLoginToken{})
	}()
}

func mustHex(value string) []byte {
	out, err := hex.DecodeString(value)
	if err != nil {
		panic(err)
	}
	return out
}
