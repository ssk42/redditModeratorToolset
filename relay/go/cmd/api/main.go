package main

import (
	"log"
	"net"
	"net/http"
	"os"
	"time"

	api "github.com/ssk42/redditModeratorToolset/relay/go/internal/api"
)

func main() {
	router := api.NewRouter()

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}

	// Bind the unimplemented development API to loopback by default.
	// A future authenticated release may explicitly use a different bind host.
	host := os.Getenv("RELAY_BIND_HOST")
	if host == "" {
		host = "127.0.0.1"
	}
	addr := net.JoinHostPort(host, port)
	server := &http.Server{
		Addr:              addr,
		Handler:           router,
		ReadTimeout:       10 * time.Second,
		ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	log.Printf("relay api listening on %s", addr)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("server error: %v", err)
	}
}
