// Package testsupport contains disposable local-only fixtures. It is imported
// only by tests, not the relay API or worker.
package testsupport

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

// The opt-in integration test refuses connections except to a loopback-only
// PostgreSQL database explicitly named relay_test_*. Every test creates
// and drops only its own unpredictable schema. No production credentials.
func OpenPostgres(t *testing.T, migrations ...string) *sql.DB {
	t.Helper()
	dsn := os.Getenv("RELAY_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("set RELAY_TEST_POSTGRES_DSN for the disposable PostgreSQL integration test")
	}
	config, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatal("invalid disposable PostgreSQL DSN")
	}
	isLocal := func(host string) bool {
		ip := net.ParseIP(host)
		return ip != nil && ip.IsLoopback()
	}
	if !isLocal(config.Host) || !strings.HasPrefix(config.Database, "relay_test_") ||
		config.TLSConfig != nil || len(config.Fallbacks) != 0 {
		t.Fatal("integration DSN must use a numeric loopback host, relay_test_* database and sslmode=disable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	admin := stdlib.OpenDB(*config)
	t.Cleanup(func() { _ = admin.Close() })
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		t.Fatal(err)
	}
	schema := "relay_test_" + hex.EncodeToString(buf[:])
	if _, err := admin.ExecContext(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal("could not create isolated fixture schema")
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := admin.ExecContext(c, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error("could not remove fixture schema")
		}
	})
	config.RuntimeParams["search_path"] = schema + ",pg_catalog"
	db := stdlib.OpenDB(*config)
	t.Cleanup(func() { _ = db.Close() })
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for _, migration := range migrations {
		if _, err := tx.ExecContext(ctx, migration); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return db
}
