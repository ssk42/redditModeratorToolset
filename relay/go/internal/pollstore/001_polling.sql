-- First isolated relay polling schema. Apply explicitly to a reviewed
-- non-production database before wiring an authorized worker. The future
-- account registry must own enrollment and add the account lifecycle FK.
CREATE TABLE relay_poll_state (
    account_id text NOT NULL CHECK (account_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    subreddit text NOT NULL CHECK (subreddit ~ '^[a-z0-9_]{1,64}$'),
    source_kind text NOT NULL CHECK (source_kind IN ('queue:new', 'modmail:new')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    allocated_sequence bigint NOT NULL DEFAULT 0 CHECK (allocated_sequence >= 0),
    committed_sequence bigint NOT NULL DEFAULT 0 CHECK (
        committed_sequence >= 0 AND committed_sequence <= allocated_sequence
    ),
    preferences jsonb NOT NULL CHECK (jsonb_typeof(preferences) = 'object'),
    cursor jsonb,
    CHECK (
        (committed_sequence = 0 AND cursor IS NULL) OR
        (committed_sequence > 0 AND cursor IS NOT NULL AND jsonb_typeof(cursor) = 'object')
    ),
    PRIMARY KEY (account_id, subreddit, source_kind)
);

CREATE TABLE relay_notification_outbox (
    account_id text NOT NULL,
    subreddit text NOT NULL,
    source_kind text NOT NULL,
    notification_key text NOT NULL CHECK (notification_key ~ '^[a-f0-9]{64}$'),
    item_id text NOT NULL CHECK (item_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    poll_sequence bigint NOT NULL CHECK (poll_sequence > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    delivered_at timestamptz,
    canceled_at timestamptz,
    CHECK (delivered_at IS NULL OR canceled_at IS NULL),
    PRIMARY KEY (account_id, subreddit, source_kind, notification_key),
    FOREIGN KEY (account_id, subreddit, source_kind)
        REFERENCES relay_poll_state (account_id, subreddit, source_kind)
        ON DELETE CASCADE
);

CREATE INDEX relay_notification_pending
    ON relay_notification_outbox (created_at, account_id, subreddit, source_kind)
    WHERE delivered_at IS NULL AND canceled_at IS NULL;
