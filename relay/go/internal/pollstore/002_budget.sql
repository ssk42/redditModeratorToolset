-- Shared app-wide and per-account API request budgets. All admissions and
-- header observations lock one group row before reading the account bucket.
-- Provision one group per actual shared OAuth-client quota, not per process.
CREATE TABLE relay_budget_group (
    group_id text PRIMARY KEY CHECK (group_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    global_burst integer NOT NULL CHECK (global_burst BETWEEN 1 AND 1000000),
    global_refill_us bigint NOT NULL CHECK (global_refill_us BETWEEN 1 AND 86400000000),
    account_burst integer NOT NULL CHECK (account_burst BETWEEN 1 AND 1000000),
    account_refill_us bigint NOT NULL CHECK (account_refill_us BETWEEN 1 AND 86400000000),
    max_accounts integer NOT NULL CHECK (max_accounts BETWEEN 1 AND 1000000),
    unknown_cooldown_us bigint NOT NULL CHECK (unknown_cooldown_us BETWEEN 1 AND 86400000000),
    tokens double precision NOT NULL CHECK (tokens >= 0 AND tokens <= global_burst),
    refreshed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    blocked_until timestamptz
);

CREATE TABLE relay_budget_account (
    group_id text NOT NULL REFERENCES relay_budget_group(group_id) ON DELETE CASCADE,
    account_id text NOT NULL CHECK (account_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    tokens double precision NOT NULL CHECK (tokens >= 0 AND tokens <= 1000000),
    refreshed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (group_id, account_id)
);
