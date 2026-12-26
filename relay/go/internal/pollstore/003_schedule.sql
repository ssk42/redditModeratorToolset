-- A due-job claim belongs to one enrolled scope. Claim and finish are
-- compare-and-swap operations using database time, not client clocks.
ALTER TABLE relay_poll_state
    ADD COLUMN next_due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    ADD COLUMN failure_count integer NOT NULL DEFAULT 0 CHECK (failure_count BETWEEN 0 AND 30),
    ADD COLUMN suspended boolean NOT NULL DEFAULT false,
    ADD COLUMN claim_id text CHECK (claim_id ~ '^[a-f0-9]{32}$'),
    ADD COLUMN claim_until timestamptz,
    ADD CONSTRAINT relay_poll_claim_pair CHECK ((claim_id IS NULL) = (claim_until IS NULL));

CREATE INDEX relay_poll_due
    ON relay_poll_state (source_kind, next_due_at, account_id, subreddit)
    WHERE NOT suspended;
