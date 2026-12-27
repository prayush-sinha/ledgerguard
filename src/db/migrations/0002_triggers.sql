-- 1. Append-only ledger immutability (forbid UPDATE / DELETE)
CREATE OR REPLACE FUNCTION prevent_ledger_mutation() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ledger_entries is append-only; post a reversal transaction instead';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_immutable ON ledger_entries;
CREATE TRIGGER trg_ledger_immutable
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

-- 2. Forbid TRUNCATE on ledger_entries
CREATE OR REPLACE FUNCTION prevent_ledger_truncate() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ledger_entries cannot be truncated';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_no_truncate ON ledger_entries;
CREATE TRIGGER trg_ledger_no_truncate
BEFORE TRUNCATE ON ledger_entries
FOR EACH STATEMENT EXECUTE FUNCTION prevent_ledger_truncate();

-- 3. Enforce account currency == transaction currency while preserving 23503 FK violations
CREATE OR REPLACE FUNCTION check_ledger_currency_match() RETURNS trigger AS $$
DECLARE
    acct_currency CHAR(3);
    tx_currency   CHAR(3);
BEGIN
    SELECT currency INTO acct_currency FROM accounts WHERE id = NEW.account_id;
    SELECT currency INTO tx_currency FROM transactions WHERE id = NEW.transaction_id;

    IF acct_currency IS NOT NULL AND tx_currency IS NOT NULL AND acct_currency <> tx_currency THEN
        RAISE EXCEPTION 'ledger entry currency mismatch: account % (%) vs transaction % (%)',
            NEW.account_id, acct_currency, NEW.transaction_id, tx_currency;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_currency_match ON ledger_entries;
CREATE TRIGGER trg_ledger_currency_match
BEFORE INSERT ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION check_ledger_currency_match();

-- 4. Deferred double-entry balance checks (evaluated at COMMIT)
CREATE OR REPLACE FUNCTION assert_transaction_balanced(p_tx_id UUID) RETURNS void AS $$
DECLARE
    tx_amount    NUMERIC(20, 4);
    debit_count  INTEGER;
    credit_count INTEGER;
    debit_sum    NUMERIC(20, 4);
    credit_sum   NUMERIC(20, 4);
BEGIN
    SELECT amount INTO tx_amount FROM transactions WHERE id = p_tx_id;
    IF tx_amount IS NULL THEN
        RETURN;
    END IF;

    SELECT
        COUNT(*) FILTER (WHERE direction = 'DEBIT'),
        COUNT(*) FILTER (WHERE direction = 'CREDIT'),
        COALESCE(SUM(amount) FILTER (WHERE direction = 'DEBIT'), 0),
        COALESCE(SUM(amount) FILTER (WHERE direction = 'CREDIT'), 0)
    INTO debit_count, credit_count, debit_sum, credit_sum
    FROM ledger_entries
    WHERE transaction_id = p_tx_id;

    IF debit_count < 1 OR credit_count < 1 THEN
        RAISE EXCEPTION 'unbalanced transaction %: requires at least 1 DEBIT and 1 CREDIT (got % DEBIT, % CREDIT)',
            p_tx_id, debit_count, credit_count;
    END IF;

    IF debit_sum <> credit_sum THEN
        RAISE EXCEPTION 'unbalanced transaction %: DEBIT sum (%) <> CREDIT sum (%)',
            p_tx_id, debit_sum, credit_sum;
    END IF;

    IF debit_sum <> tx_amount THEN
        RAISE EXCEPTION 'unbalanced transaction %: DEBIT sum (%) <> transaction amount (%)',
            p_tx_id, debit_sum, tx_amount;
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION verify_ledger_balanced_entry() RETURNS trigger AS $$
BEGIN
    PERFORM assert_transaction_balanced(NEW.transaction_id);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION verify_ledger_balanced_tx() RETURNS trigger AS $$
BEGIN
    PERFORM assert_transaction_balanced(NEW.id);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_balanced_entry ON ledger_entries;
CREATE CONSTRAINT TRIGGER trg_ledger_balanced_entry
AFTER INSERT ON ledger_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION verify_ledger_balanced_entry();

DROP TRIGGER IF EXISTS trg_ledger_balanced_tx ON transactions;
CREATE CONSTRAINT TRIGGER trg_ledger_balanced_tx
AFTER INSERT ON transactions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION verify_ledger_balanced_tx();

-- 5. Transaction state machine & immutable column protection
CREATE OR REPLACE FUNCTION enforce_transaction_transition() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'transactions is immutable; cannot delete';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.tx_type IS DISTINCT FROM OLD.tx_type
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.reversed_transaction_id IS DISTINCT FROM OLD.reversed_transaction_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'transactions immutable columns cannot be modified';
    END IF;

    IF OLD.status = 'REVERSED' THEN
        RAISE EXCEPTION 'illegal transaction state transition: REVERSED is terminal (tx %)', OLD.id;
    END IF;

    IF OLD.status = 'POSTED' AND NEW.status NOT IN ('POSTED', 'DISPUTED', 'REVERSED') THEN
        RAISE EXCEPTION 'illegal transaction state transition: % -> %', OLD.status, NEW.status;
    END IF;

    IF OLD.status = 'DISPUTED' AND NEW.status NOT IN ('DISPUTED', 'POSTED', 'REVERSED') THEN
        RAISE EXCEPTION 'illegal transaction state transition: % -> %', OLD.status, NEW.status;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_transactions_transition ON transactions;
CREATE TRIGGER trg_transactions_transition
BEFORE UPDATE OR DELETE ON transactions
FOR EACH ROW EXECUTE FUNCTION enforce_transaction_transition();
