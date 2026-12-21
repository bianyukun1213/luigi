//go:build testtransport

package main

import (
	"crypto/rsa"
	"encoding/gob"
	"fmt"
	"math/big"
	"os"

	"github.com/gotd/td/exchange"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/telegram/dcs"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/transport"
)

// testTransportConfig mirrors the gob-encoded configuration written by the
// root-package end-to-end test. This file is excluded from normal builds.
type testTransportConfig struct {
	DC          int
	Addresses   []testTransportAddress
	Keys        []testTransportKey
	SessionRoot string
}

type testTransportAddress struct {
	ID     int
	IP     string
	Port   int
	IPv6   bool
	Static bool
}

type testTransportKey struct {
	Modulus  []byte
	Exponent int
}

func init() {
	path := os.Getenv("TELEGRAM_EXPORTER_TEST_TRANSPORT")
	if path == "" {
		return
	}
	file, err := os.Open(path)
	if err != nil {
		panic(fmt.Sprintf("test transport: open config: %v", err))
	}
	defer file.Close()
	var cfg testTransportConfig
	if err := gob.NewDecoder(file).Decode(&cfg); err != nil {
		panic(fmt.Sprintf("test transport: decode config: %v", err))
	}

	keys := make([]exchange.PublicKey, 0, len(cfg.Keys))
	for _, key := range cfg.Keys {
		keys = append(keys, exchange.PublicKey{
			RSA: &rsa.PublicKey{
				N: new(big.Int).SetBytes(key.Modulus),
				E: key.Exponent,
			},
		})
	}
	options := make([]tg.DCOption, 0, len(cfg.Addresses))
	for _, address := range cfg.Addresses {
		options = append(options, tg.DCOption{
			ID:        address.ID,
			IPAddress: address.IP,
			Port:      address.Port,
			Ipv6:      address.IPv6,
			Static:    address.Static,
		})
	}
	clientOptions = telegram.Options{
		PublicKeys: keys,
		DC:         cfg.DC,
		DCList:     dcs.List{Options: options},
		Resolver:   dcs.Plain(dcs.PlainOptions{Protocol: transport.Intermediate}),
	}
	sessionRoot = cfg.SessionRoot
}
