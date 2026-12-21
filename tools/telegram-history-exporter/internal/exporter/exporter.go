// Package exporter owns the exporter account's MTProto authentication and
// logout lifecycle. It is independent of channel selection and bundle output.
package exporter

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/gotd/log"
	"github.com/gotd/td/session"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/telegram/auth"
	"github.com/gotd/td/telegram/auth/qrlogin"
	"github.com/gotd/td/tg"
)

const (
	EnvAPIID             = "TELEGRAM_API_ID"
	EnvAPIHash           = "TELEGRAM_API_HASH"
	EnvSessionPassphrase = "TELEGRAM_SESSION_PASSPHRASE"
	EnvTwoFactorPassword = "TELEGRAM_2FA_PASSWORD"
	EnvPhone             = "TELEGRAM_PHONE"
	EnvLoginCode         = "TELEGRAM_LOGIN_CODE"
)

// Method is an interactive Telegram authorization flow.
type Method string

const (
	MethodQR    Method = "qr"
	MethodPhone Method = "phone"
)

// Credentials supplies the interactive values requested by Telegram. Values
// returned from these methods are never logged by this package.
type Credentials interface {
	Phone(ctx context.Context) (string, error)
	Code(ctx context.Context, sent *tg.AuthSentCode) (string, error)
	Password(ctx context.Context) (string, error)
}

// LoginRequest configures one in-memory or named-session login. A nil
// SessionStorage keeps all authorization material in process memory.
type LoginRequest struct {
	APIID          int
	APIHash        string
	Method         Method
	SessionStorage session.Storage
	ClientOptions  telegram.Options
	Credentials    Credentials
	ShowQR         func(ctx context.Context, token qrlogin.Token) error
}

// Authorized is the reusable client handle passed to later exporter
// operations in the same process.
type Authorized struct {
	Client *telegram.Client
	User   *tg.User
	Reused bool
}

// LoginResult reports the authenticated account and whether an existing
// authorization was reopened without a new Telegram login.
type LoginResult struct {
	User   *tg.User
	Reused bool
}

// Login authenticates or reopens the exporter account and keeps the client
// running for the duration of after, if supplied.
func Login(ctx context.Context, req LoginRequest, after func(context.Context, *Authorized) error) (LoginResult, error) {
	if req.APIID <= 0 || strings.TrimSpace(req.APIHash) == "" {
		return LoginResult{}, errors.New("application credentials are not configured")
	}
	if req.Method != MethodQR && req.Method != MethodPhone {
		return LoginResult{}, fmt.Errorf("unsupported login method %q", req.Method)
	}
	if req.Credentials == nil {
		return LoginResult{}, errors.New("credential input is not configured")
	}
	if req.Method == MethodQR && req.ShowQR == nil {
		return LoginResult{}, errors.New("QR display is not configured")
	}
	storage := req.SessionStorage
	if storage == nil {
		storage = &session.StorageMemory{}
	}

	dispatcher := tg.NewUpdateDispatcher()
	loggedIn := qrlogin.OnLoginToken(dispatcher)
	opts := req.ClientOptions
	opts.SessionStorage = storage
	opts.UpdateHandler = dispatcher
	opts.NoUpdates = false
	// Authentication material and phone/code details must never reach a
	// dependency's logger. Our CLI owns the small set of safe status lines.
	opts.Logger = log.Nop

	client := telegram.NewClient(req.APIID, req.APIHash, opts)
	var result LoginResult
	err := client.Run(ctx, func(ctx context.Context) error {
		status, err := client.Auth().Status(ctx)
		if err != nil {
			return fmt.Errorf("check Telegram authorization: %w", err)
		}
		if status.Authorized {
			user := status.User
			if user == nil {
				user, err = client.Self(ctx)
				if err != nil {
					return fmt.Errorf("read Telegram account: %w", err)
				}
			}
			if err := validateUser(user); err != nil {
				return err
			}
			result = LoginResult{User: user, Reused: true}
		} else {
			user, err := authorize(ctx, client, req, loggedIn)
			if err != nil {
				return err
			}
			if err := validateUser(user); err != nil {
				return err
			}
			result = LoginResult{User: user}
		}

		if after != nil {
			if err := after(ctx, &Authorized{Client: client, User: result.User, Reused: result.Reused}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return LoginResult{}, err
	}
	return result, nil
}

func authorize(
	ctx context.Context,
	client *telegram.Client,
	req LoginRequest,
	loggedIn qrlogin.LoggedIn,
) (*tg.User, error) {
	switch req.Method {
	case MethodPhone:
		flow := auth.NewFlow(phoneAuthenticator{credentials: req.Credentials}, auth.SendCodeOptions{})
		if err := flow.Run(ctx, client.Auth()); err != nil {
			return nil, fmt.Errorf("phone login: %w", err)
		}
		user, err := client.Self(ctx)
		if err != nil {
			return nil, fmt.Errorf("read Telegram account after phone login: %w", err)
		}
		return user, nil
	case MethodQR:
		qr := qrlogin.NewQR(client.API(), req.APIID, req.APIHash, qrlogin.Options{
			Migrate:  client.MigrateTo,
			Password: req.Credentials.Password,
		})
		authorization, err := qr.Auth(ctx, loggedIn, req.ShowQR)
		if err != nil {
			return nil, fmt.Errorf("QR login: %w", err)
		}
		if user, ok := authorization.User.(*tg.User); ok && user.ID != 0 {
			return user, nil
		}
		user, err := client.Self(ctx)
		if err != nil {
			return nil, fmt.Errorf("read Telegram account after QR login: %w", err)
		}
		return user, nil
	default:
		return nil, fmt.Errorf("unsupported login method %q", req.Method)
	}
}

func validateUser(user *tg.User) error {
	if user == nil || user.ID == 0 {
		return errors.New("Telegram returned no authorized account")
	}
	if user.Bot {
		return errors.New("the exporter requires a Telegram user account; bot accounts are not supported")
	}
	return nil
}

type phoneAuthenticator struct {
	credentials Credentials
}

func (a phoneAuthenticator) Phone(ctx context.Context) (string, error) {
	return a.credentials.Phone(ctx)
}

func (a phoneAuthenticator) Code(ctx context.Context, sent *tg.AuthSentCode) (string, error) {
	return a.credentials.Code(ctx, sent)
}

func (a phoneAuthenticator) Password(ctx context.Context) (string, error) {
	return a.credentials.Password(ctx)
}

func (a phoneAuthenticator) AcceptTermsOfService(context.Context, tg.HelpTermsOfService) error {
	return errors.New("account registration is not supported; sign in with an existing Telegram account")
}

func (a phoneAuthenticator) SignUp(context.Context) (auth.UserInfo, error) {
	return auth.UserInfo{}, errors.New("account registration is not supported; sign in with an existing Telegram account")
}

// LogoutRequest configures revocation of a previously authorized session.
type LogoutRequest struct {
	APIID          int
	APIHash        string
	SessionStorage session.Storage
	ClientOptions  telegram.Options
}

// LogoutResult reports the independent remote and local outcomes of logout.
type LogoutResult struct {
	RemoteRevoked     bool
	LocalStateRemoved bool
}

// RemoteLogoutError reports that Telegram did not confirm revocation. Local
// cleanup is still attempted and reported separately in LogoutResult.
type RemoteLogoutError struct {
	Err error
}

func (e *RemoteLogoutError) Error() string {
	return "Telegram did not confirm logout: " + e.Err.Error()
}

func (e *RemoteLogoutError) Unwrap() error {
	return e.Err
}

// Logout revokes the current Telegram authorization and wipes its stored
// session. Once the stored state is available, local state is removed even
// when Telegram cannot be reached or rejects the logout request.
func Logout(ctx context.Context, req LogoutRequest) (LogoutResult, error) {
	if req.APIID <= 0 || strings.TrimSpace(req.APIHash) == "" {
		return LogoutResult{}, errors.New("application credentials are not configured")
	}
	if req.SessionStorage == nil {
		return LogoutResult{}, errors.New("a saved session is required for logout")
	}

	opts := req.ClientOptions
	opts.SessionStorage = req.SessionStorage
	opts.Logger = log.Nop

	client := telegram.NewClient(req.APIID, req.APIHash, opts)
	var logoutErr error
	runErr := client.Run(ctx, func(ctx context.Context) error {
		_, err := client.LogOut(ctx)
		if err != nil {
			logoutErr = err
		}
		// The caller reports the outcome with a local-cleanup warning. Stop
		// the client cleanly after the attempt.
		return nil
	})

	var result LogoutResult
	result.RemoteRevoked = logoutErr == nil && runErr == nil

	// LogOut wipes storage itself. Repeat the wipe so a connection failure
	// before the callback, a failed RPC, or a cancelled context still retires
	// local state. Use a fresh context because the command context may already
	// be cancelled.
	wipeErr := req.SessionStorage.StoreSession(context.Background(), nil)
	result.LocalStateRemoved = wipeErr == nil

	if logoutErr != nil {
		return result, &RemoteLogoutError{Err: logoutErr}
	}
	if runErr != nil {
		return result, &RemoteLogoutError{Err: runErr}
	}
	if wipeErr != nil {
		return result, fmt.Errorf("Telegram revoked the login, but local session removal failed: %w", wipeErr)
	}
	return result, nil
}
