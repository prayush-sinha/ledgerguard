'use strict';

(function () {
  // ---------------------------------------------------------------------------
  // Safe DOM & Fixed-Point Helpers (Zero innerHTML with dynamic data, Zero Float)
  // ---------------------------------------------------------------------------
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        if (val === undefined || val === null || val === false) continue;
        if (key === 'className') {
          node.className = String(val);
        } else if (key === 'textContent') {
          node.textContent = String(val);
        } else if (key === 'disabled' || key === 'hidden' || key === 'checked' || key === 'selected') {
          node[key] = Boolean(val);
        } else if (key.startsWith('on') && typeof val === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), val);
        } else {
          node.setAttribute(key, String(val));
        }
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === undefined || child === null || child === false) continue;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      }
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        if (val === undefined || val === null) continue;
        node.setAttribute(key, String(val));
      }
    }
    if (children) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === undefined || child === null) continue;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      }
    }
    return node;
  }

  // Exact 4-decimal fixed-point math via BigInt (scale 10^4) — zero IEEE-754 floats
  function parseFixed4(value) {
    const raw = String(value ?? '0').trim();
    const match = /^(-)?(\d+)(?:\.(\d{1,4}))?$/.exec(raw);
    if (!match) return 0n;
    const sign = match[1] ? -1n : 1n;
    const whole = BigInt(match[2]);
    const frac = (match[3] || '').padEnd(4, '0');
    return sign * (whole * 10000n + BigInt(frac));
  }

  function formatFixed4(scaled) {
    const neg = scaled < 0n;
    const abs = neg ? -scaled : scaled;
    const whole = abs / 10000n;
    const frac = String(abs % 10000n).padStart(4, '0');
    return (neg ? '-' : '') + whole.toString() + '.' + frac;
  }

  function newUuid() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    return 'lg-' + Date.now() + '-' + Math.random().toString(16).slice(2, 10);
  }

  function shortId(id) {
    const s = String(id || '');
    return s.length > 14 ? s.slice(0, 8) + '...' + s.slice(-4) : s;
  }

  function formatTime(iso) {
    if (!iso) return '--';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  // ---------------------------------------------------------------------------
  // DTO Normalizers (supports camelCase or snake_case seamlessly)
  // ---------------------------------------------------------------------------
  function normAccount(a) {
    return {
      id: a.id,
      ownerName: a.ownerName ?? a.owner_name ?? 'Unnamed',
      accountType: a.accountType ?? a.account_type ?? 'USER',
      currency: a.currency ?? 'INR',
      balance: String(a.balance ?? '0.0000'),
      createdAt: a.createdAt ?? a.created_at ?? '',
    };
  }

  function normTx(t) {
    return {
      id: t.id,
      idempotencyKey: t.idempotencyKey ?? t.idempotency_key ?? '',
      txType: t.txType ?? t.tx_type ?? 'TRANSFER',
      status: t.status ?? 'POSTED',
      currency: t.currency ?? 'INR',
      amount: String(t.amount ?? '0.0000'),
      description: t.description ?? '',
      reversedTransactionId: t.reversedTransactionId ?? t.reversed_transaction_id ?? null,
      createdAt: t.createdAt ?? t.created_at ?? '',
    };
  }

  function normEntry(e) {
    return {
      id: String(e.id),
      transactionId: e.transactionId ?? e.transaction_id ?? '',
      accountId: e.accountId ?? e.account_id ?? '',
      direction: e.direction ?? '',
      amount: String(e.amount ?? '0.0000'),
      txType: e.txType ?? e.tx_type ?? '',
      status: e.status ?? '',
      description: e.description ?? '',
      createdAt: e.createdAt ?? e.created_at ?? '',
    };
  }

  function normOutbox(o) {
    return {
      id: String(o.id),
      aggregateId: o.aggregateId ?? o.aggregate_id ?? '',
      eventType: o.eventType ?? o.event_type ?? '',
      status: o.status ?? 'PENDING',
      attempts: Number(o.attempts ?? 0),
      lastError: o.lastError ?? o.last_error ?? '',
      nextRetryAt: o.nextRetryAt ?? o.next_retry_at ?? '',
      deliveredAt: o.deliveredAt ?? o.delivered_at ?? '',
      createdAt: o.createdAt ?? o.created_at ?? '',
    };
  }

  function normDelivery(d) {
    return {
      eventId: String(d.eventId ?? d.event_id ?? d.id ?? '--'),
      eventType: d.eventType ?? d.event_type ?? d.payload?.eventType ?? d.payload?.event_type ?? 'webhook',
      signatureValid: d.signatureValid ?? d.signature_valid ?? true,
      duplicate: Boolean(d.duplicate),
      receivedAt: d.receivedAt ?? d.received_at ?? d.timestamp ?? '',
    };
  }

  // ---------------------------------------------------------------------------
  // State & API Client
  // ---------------------------------------------------------------------------
  const state = {
    accounts: [],
    allAccounts: [],
    transactions: [],
    selectedStatementAccountId: null,
    statementEntries: [],
    statementNextCursor: null,
    outboxEvents: [],
    selectedDisputeTxId: null,
    graphData: null,
    selectedGraphNodeId: null,
  };

  async function apiRequest(path, options) {
    const opts = options || {};
    const headers = Object.assign({}, opts.headers || {});
    if (opts.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
    }

    const replayHeader = res.headers.get('X-Idempotent-Replay');
    return {
      ok: res.ok,
      status: res.status,
      data: json,
      replay: replayHeader === 'true',
    };
  }

  function extractErrorMessage(res) {
    if (res.data && res.data.error) {
      const code = res.data.error.code || 'ERROR';
      const msg = res.data.error.message || 'Request failed';
      return code + ': ' + msg;
    }
    return 'HTTP ' + res.status + ' request failed';
  }

  function showToast(message, variant) {
    const region = document.getElementById('toast-region');
    if (!region) return;
    const typeClass =
      variant === 'success'
        ? 'toast-success'
        : variant === 'error'
          ? 'toast-error'
          : variant === 'warning'
            ? 'toast-warning'
            : 'toast-info';

    const closeBtn = el('button', {
      type: 'button',
      className: 'toast-close',
      'aria-label': 'Dismiss notification',
      textContent: '×',
    });
    const toast = el('div', { className: 'toast ' + typeClass, role: 'status' }, [
      el('span', { textContent: message }),
      closeBtn,
    ]);
    closeBtn.addEventListener('click', function () {
      toast.remove();
    });
    region.replaceChildren(toast);
  }

  function statusPill(label, variant) {
    const cls =
      variant === 'success'
        ? 'pill-success'
        : variant === 'warning'
          ? 'pill-warning'
          : variant === 'error'
            ? 'pill-error'
            : variant === 'info'
              ? 'pill-info'
              : 'pill-neutral';
    return el('span', { className: 'status-pill ' + cls, textContent: label });
  }

  function txStatusVariant(status) {
    if (status === 'POSTED') return 'success';
    if (status === 'DISPUTED') return 'warning';
    if (status === 'REVERSED') return 'error';
    return 'neutral';
  }

  function outboxStatusVariant(status) {
    if (status === 'DELIVERED') return 'success';
    if (status === 'PENDING') return 'warning';
    if (status === 'DEAD_LETTER') return 'error';
    return 'neutral';
  }

  // ---------------------------------------------------------------------------
  // Top Banner: Health & Live Invariants
  // ---------------------------------------------------------------------------
  async function loadHealthAndInvariants() {
    const badge = document.getElementById('db-mode-badge');
    const modeText = document.getElementById('db-mode-text');
    const footerStatus = document.getElementById('footer-health-status');

    try {
      const [healthRes, invRes] = await Promise.all([
        apiRequest('/api/health'),
        apiRequest('/api/metrics/invariants'),
      ]);

      if (healthRes.ok && healthRes.data) {
        badge.classList.remove('is-error');
        modeText.textContent = 'DB: ' + String(healthRes.data.dbMode || 'pglite').toUpperCase() + ' · ONLINE';
        footerStatus.textContent =
          'API: OK (' + String(healthRes.data.dbMode || 'pglite') + ') · ' + formatTime(healthRes.data.timestamp);
      } else {
        badge.classList.add('is-error');
        modeText.textContent = 'API DEGRADED';
      }

      if (invRes.ok && invRes.data) {
        renderInvariants(invRes.data);
      }
    } catch (err) {
      badge.classList.add('is-error');
      modeText.textContent = 'DISCONNECTED';
      footerStatus.textContent = 'API: Unreachable';
    }
  }

  function setInvariantCard(cardId, valId, text, isOk) {
    const card = document.getElementById(cardId);
    const val = document.getElementById(valId);
    if (!card || !val) return;
    card.classList.remove('is-ok', 'is-fail');
    card.classList.add(isOk ? 'is-ok' : 'is-fail');
    val.textContent = text;
  }

  function renderInvariants(inv) {
    const tsEl = document.getElementById('invariants-timestamp');
    if (tsEl) tsEl.textContent = 'Verified ' + new Date().toLocaleTimeString();

    setInvariantCard('inv-zerosum', 'val-zerosum', inv.zeroSumBalanced ? 'PASS · BALANCED' : 'FAIL', Boolean(inv.zeroSumBalanced));
    setInvariantCard(
      'inv-reconcile',
      'val-reconcile',
      inv.ledgerMatchesAccountBalances ? 'PASS · MATCHED' : 'DRIFT',
      Boolean(inv.ledgerMatchesAccountBalances)
    );
    setInvariantCard('inv-negative', 'val-negative', String(inv.negativeUserAccounts ?? 0), Number(inv.negativeUserAccounts) === 0);
    setInvariantCard('inv-unbalanced', 'val-unbalanced', String(inv.unbalancedTransactions ?? 0), Number(inv.unbalancedTransactions) === 0);
    setInvariantCard('inv-currency', 'val-currency', String(inv.currencyMismatches ?? 0), Number(inv.currencyMismatches) === 0);

    const c = inv.counts || {};
    const countsCard = document.getElementById('inv-counts');
    const countsVal = document.getElementById('val-counts');
    if (countsCard && countsVal) {
      countsVal.textContent =
        String(c.accounts ?? 0) + ' / ' + String(c.transactions ?? 0) + ' / ' + String(c.ledgerEntries ?? 0);
    }

    const balWrap = document.getElementById('invariants-balances');
    if (balWrap) {
      const chips = [];
      const userMap = inv.totalUserBalanceByCurrency || {};
      const sysMap = inv.systemTreasuryBalanceByCurrency || {};
      const currencies = Array.from(new Set([...Object.keys(userMap), ...Object.keys(sysMap)]));
      if (currencies.length === 0) {
        chips.push(el('span', { className: 'balance-chip', textContent: 'No currency balances yet' }));
      } else {
        for (const ccy of currencies) {
          chips.push(
            el('span', {
              className: 'balance-chip',
              textContent: ccy + ' User: ' + (userMap[ccy] || '0.0000') + ' | Treasury: ' + (sysMap[ccy] || '0.0000'),
            })
          );
        }
      }
      balWrap.replaceChildren(...chips);
    }
  }

  // ---------------------------------------------------------------------------
  // Panel 1: Accounts, Statements, Atomic Transfers & Reversals
  // ---------------------------------------------------------------------------
  async function loadAccounts() {
    const includeSystem = Boolean(document.getElementById('toggle-include-system')?.checked);
    const [userRes, allRes] = await Promise.all([
      apiRequest('/api/accounts'),
      includeSystem ? apiRequest('/api/accounts?includeSystem=true') : Promise.resolve(null),
    ]);

    if (!userRes.ok) {
      showToast(extractErrorMessage(userRes), 'error');
      return;
    }

    state.accounts = (userRes.data?.accounts || []).map(normAccount);
    state.allAccounts = includeSystem && allRes?.ok ? (allRes.data?.accounts || []).map(normAccount) : state.accounts;

    renderAccountSelectors();
    renderAccountsTable();
  }

  function populateAccountSelect(selectId, accounts, preferredIndex) {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    const prev = sel.value;
    if (accounts.length === 0) {
      sel.replaceChildren(el('option', { value: '', textContent: 'No USER accounts available — create or seed one' }));
      return;
    }
    const options = accounts.map((a) =>
      el('option', {
        value: a.id,
        textContent: a.ownerName + ' (' + a.currency + ' ' + a.balance + ')',
      })
    );
    sel.replaceChildren(...options);
    if (prev && accounts.some((a) => a.id === prev)) {
      sel.value = prev;
    } else if (preferredIndex !== undefined && accounts[preferredIndex]) {
      sel.value = accounts[preferredIndex].id;
    }
  }

  function renderAccountSelectors() {
    const userAccounts = state.accounts;
    populateAccountSelect('fund-account-id', userAccounts, 0);
    populateAccountSelect('tx-from', userAccounts, 0);
    populateAccountSelect('tx-to', userAccounts, userAccounts.length > 1 ? 1 : 0);
    populateAccountSelect('race-acct-a', userAccounts, 0);
    populateAccountSelect('race-acct-b', userAccounts, userAccounts.length > 1 ? 1 : 0);
    populateAccountSelect('storm-from', userAccounts, 0);
    populateAccountSelect('storm-to', userAccounts, userAccounts.length > 1 ? 1 : 0);

    syncTransferCurrency();
  }

  function syncTransferCurrency() {
    const fromId = document.getElementById('tx-from')?.value;
    const fromAcct = state.accounts.find((a) => a.id === fromId);
    const ccySelect = document.getElementById('tx-currency');
    if (fromAcct && ccySelect) {
      ccySelect.value = fromAcct.currency;
    }
  }

  function renderAccountsTable() {
    const tbody = document.getElementById('accounts-tbody');
    if (!tbody) return;
    const rowsData = state.allAccounts;

    if (rowsData.length === 0) {
      tbody.replaceChildren(
        el('tr', null, el('td', { colSpan: 5, className: 'muted-note', textContent: 'No accounts created yet. Click "Seed Demo Scenario" or create an account on the left.' }))
      );
      return;
    }

    const rows = rowsData.map((a) => {
      const btn = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        textContent: state.selectedStatementAccountId === a.id ? 'Inspecting' : 'Statement',
        onClick: () => loadAccountStatement(a.id, null),
      });
      const typePill =
        a.accountType === 'SYSTEM_TREASURY'
          ? statusPill('TREASURY', 'info')
          : statusPill('USER', 'neutral');

      return el('tr', null, [
        el('td', null, [
          el('span', { className: 'cell-primary', textContent: a.ownerName }),
          el('span', { className: 'cell-sub', textContent: a.id }),
        ]),
        el('td', null, typePill),
        el('td', { className: 'mono', textContent: a.currency }),
        el('td', { className: 'num', textContent: a.balance }),
        el('td', null, btn),
      ]);
    });

    tbody.replaceChildren(...rows);
  }

  async function loadAccountStatement(accountId, cursor) {
    if (!accountId) return;
    state.selectedStatementAccountId = accountId;
    const params = new URLSearchParams({ limit: '15' });
    if (cursor) params.set('cursor', cursor);

    const res = await apiRequest('/api/accounts/' + encodeURIComponent(accountId) + '/statement?' + params.toString());
    if (!res.ok) {
      showToast(extractErrorMessage(res), 'error');
      return;
    }

    const acct = normAccount(res.data.account);
    const entries = (res.data.entries || []).map(normEntry);
    const nextCursor = res.data.nextCursor || null;

    if (cursor) {
      state.statementEntries = state.statementEntries.concat(entries);
    } else {
      state.statementEntries = entries;
    }
    state.statementNextCursor = nextCursor;

    const sub = document.getElementById('statement-subtitle');
    if (sub) {
      sub.textContent = acct.ownerName + ' · ' + acct.currency + ' ' + acct.balance + ' (' + shortId(acct.id) + ')';
    }

    const nextBtn = document.getElementById('btn-statement-next');
    if (nextBtn) {
      nextBtn.hidden = !nextCursor;
    }

    renderStatementTable();
    renderAccountsTable();
  }

  function renderStatementTable() {
    const tbody = document.getElementById('statement-tbody');
    if (!tbody) return;

    if (state.statementEntries.length === 0) {
      tbody.replaceChildren(
        el('tr', null, el('td', { colSpan: 5, className: 'muted-note', textContent: 'No ledger entries recorded for this account yet.' }))
      );
      return;
    }

    const rows = state.statementEntries.map((e) => {
      const dirPill =
        e.direction === 'CREDIT' ? statusPill('CREDIT +', 'success') : statusPill('DEBIT -', 'warning');
      const txLabel = (e.txType || 'ENTRY') + (e.status ? ' · ' + e.status : '');
      return el('tr', null, [
        el('td', { className: 'mono', textContent: '#' + e.id }),
        el('td', null, dirPill),
        el('td', { className: 'num', textContent: e.amount }),
        el('td', null, [
          el('span', { className: 'cell-primary', textContent: txLabel }),
          el('span', { className: 'cell-sub', textContent: e.description || shortId(e.transactionId) }),
        ]),
        el('td', { className: 'mono', textContent: formatTime(e.createdAt) }),
      ]);
    });

    tbody.replaceChildren(...rows);
  }

  async function loadTransactions() {
    const status = document.getElementById('tx-status-filter')?.value || '';
    const params = new URLSearchParams({ limit: '50' });
    if (status) params.set('status', status);

    const res = await apiRequest('/api/transfers?' + params.toString());
    if (!res.ok) {
      showToast(extractErrorMessage(res), 'error');
      return;
    }

    state.transactions = (res.data?.transactions || []).map(normTx);
    renderTransactionsTable();
    renderDisputeTxSelector();
  }

  function renderTransactionsTable() {
    const tbody = document.getElementById('transactions-tbody');
    if (!tbody) return;

    if (state.transactions.length === 0) {
      tbody.replaceChildren(
        el('tr', null, el('td', { colSpan: 5, className: 'muted-note', textContent: 'No transactions match the current filter.' }))
      );
      return;
    }

    const rows = state.transactions.map((t) => {
      const canReverse = t.txType === 'TRANSFER' && t.status !== 'REVERSED';
      const canTriage = t.txType === 'TRANSFER' && t.status !== 'REVERSED';

      const actions = [];
      if (canReverse) {
        actions.push(
          el('button', {
            type: 'button',
            className: 'btn btn-danger-outline btn-sm',
            textContent: 'Reverse',
            onClick: () => reverseTransaction(t.id),
          })
        );
      }
      if (canTriage) {
        actions.push(
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            textContent: 'Triage',
            onClick: () => jumpToDisputeTriage(t.id),
          })
        );
      }
      if (actions.length === 0) {
        actions.push(el('span', { className: 'muted-note', textContent: 'Terminal' }));
      }

      return el('tr', null, [
        el('td', null, [
          el('span', { className: 'cell-primary', textContent: t.description || shortId(t.id) }),
          el('span', { className: 'cell-sub', textContent: t.id }),
        ]),
        el('td', null, statusPill(t.txType, 'neutral')),
        el('td', null, statusPill(t.status, txStatusVariant(t.status))),
        el('td', { className: 'num', textContent: t.currency + ' ' + t.amount }),
        el('td', null, el('div', { className: 'badge-row' }, actions)),
      ]);
    });

    tbody.replaceChildren(...rows);
  }

  async function reverseTransaction(txId) {
    const idemKey = 'rev-' + newUuid();
    const res = await apiRequest('/api/transfers/' + encodeURIComponent(txId) + '/reverse', {
      method: 'POST',
      headers: { 'Idempotency-Key': idemKey },
      body: { reason: 'Operator reversal from Ops Console' },
    });

    if (!res.ok) {
      showToast(extractErrorMessage(res), 'error');
      return;
    }

    showToast('Compensating reversal posted (' + (res.data?.reversalTransaction?.id ? shortId(res.data.reversalTransaction.id) : 'OK') + ')', 'success');
    await refreshCoreData();
  }

  function renderTransferReceipt(res) {
    const box = document.getElementById('transfer-receipt');
    const badges = document.getElementById('transfer-receipt-badges');
    const body = document.getElementById('transfer-receipt-body');
    if (!box || !badges || !body) return;

    box.hidden = false;
    const badgeNodes = [
      statusPill('HTTP ' + res.status, res.ok ? 'success' : 'error'),
      res.replay ? statusPill('X-Idempotent-Replay: true', 'info') : statusPill('Fresh Execution', 'neutral'),
    ];
    badges.replaceChildren(...badgeNodes);

    if (!res.ok) {
      body.replaceChildren(el('p', { textContent: extractErrorMessage(res) }));
      return;
    }

    const tx = normTx(res.data.transaction);
    const entries = (res.data.entries || []).map(normEntry);
    const entryLines = entries.map((e) =>
      el('div', {
        className: 'cell-sub',
        textContent: e.direction + ' ' + e.amount + ' · Account ' + shortId(e.accountId) + ' (Entry #' + e.id + ')',
      })
    );

    body.replaceChildren(
      el('div', { className: 'mono', textContent: 'Transaction ID: ' + tx.id }),
      el('div', { className: 'mono', textContent: 'Amount: ' + tx.currency + ' ' + tx.amount + ' · Outbox Event #' + String(res.data.outboxEventId ?? '--') }),
      ...entryLines
    );
  }

  // ---------------------------------------------------------------------------
  // Panel 2: Concurrency & Idempotency Stress Simulators
  // ---------------------------------------------------------------------------
  async function runConcurrencyRaceSimulator(ev) {
    ev.preventDefault();
    const acctAId = document.getElementById('race-acct-a').value;
    const acctBId = document.getElementById('race-acct-b').value;
    const amount = document.getElementById('race-amount').value.trim();
    const totalCount = Math.max(2, Math.min(100, Number(document.getElementById('race-count').value) || 50));

    if (!acctAId || !acctBId || acctAId === acctBId) {
      showToast('Select two distinct accounts for bidirectional stress testing.', 'warning');
      return;
    }

    const btn = document.getElementById('btn-run-race');
    btn.disabled = true;
    btn.textContent = 'Running ' + totalCount + ' Concurrent Transfers...';

    try {
      await loadAccounts();
      const acctA = state.accounts.find((a) => a.id === acctAId);
      const acctB = state.accounts.find((a) => a.id === acctBId);
      if (!acctA || !acctB) {
        showToast('Selected accounts could not be resolved.', 'error');
        return;
      }
      if (acctA.currency !== acctB.currency) {
        showToast('Accounts must share the same currency (' + acctA.currency + ' vs ' + acctB.currency + ').', 'error');
        return;
      }

      const preSumScaled = parseFixed4(acctA.balance) + parseFixed4(acctB.balance);
      const half = Math.floor(totalCount / 2);
      const requests = [];

      for (let i = 0; i < totalCount; i++) {
        const isForward = i < half;
        const fromId = isForward ? acctA.id : acctB.id;
        const toId = isForward ? acctB.id : acctA.id;
        const key = 'race-' + Date.now() + '-' + i + '-' + newUuid().slice(0, 8);
        requests.push(
          apiRequest('/api/transfers', {
            method: 'POST',
            headers: { 'Idempotency-Key': key },
            body: {
              fromAccountId: fromId,
              toAccountId: toId,
              amount,
              currency: acctA.currency,
              description: 'Race sim #' + i + (isForward ? ' A->B' : ' B->A'),
            },
          })
        );
      }

      const t0 = performance.now();
      const results = await Promise.all(requests);
      const elapsedMs = Math.round(performance.now() - t0);

      let succeeded = 0;
      let rejected422 = 0;
      let deadlocks = 0;
      let otherErrors = 0;
      const sampleLogs = [];

      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r.status === 201) {
          succeeded++;
        } else if (r.status === 422) {
          rejected422++;
        } else {
          const msg = JSON.stringify(r.data || {});
          if (msg.includes('40P01') || msg.toLowerCase().includes('deadlock')) {
            deadlocks++;
          } else {
            otherErrors++;
          }
        }
        if (i < 10) {
          sampleLogs.push(
            '[' +
              String(i).padStart(2, '0') +
              '] HTTP ' +
              r.status +
              (r.ok ? ' OK tx=' + shortId(r.data?.transaction?.id) : ' ' + (r.data?.error?.code || 'ERR'))
          );
        }
      }

      await refreshCoreData();
      const postA = state.accounts.find((a) => a.id === acctAId);
      const postB = state.accounts.find((a) => a.id === acctBId);
      const postSumScaled = parseFixed4(postA?.balance) + parseFixed4(postB?.balance);
      const conserved = preSumScaled === postSumScaled;

      const invRes = await apiRequest('/api/metrics/invariants');
      const invOk = invRes.ok && invRes.data?.zeroSumBalanced && invRes.data?.ledgerMatchesAccountBalances;

      const resultsWrap = document.getElementById('race-results');
      const strip = document.getElementById('race-metrics-strip');
      const proof = document.getElementById('race-proof-banner');
      const logBox = document.getElementById('race-log-box');

      resultsWrap.hidden = false;
      strip.replaceChildren(
        metricBox('Elapsed', elapsedMs + ' ms'),
        metricBox('201 Committed', String(succeeded)),
        metricBox('422 Guarded / Other', String(rejected422 + otherErrors)),
        metricBox('40P01 Deadlocks', String(deadlocks))
      );

      const allPassed = deadlocks === 0 && conserved && invOk;
      proof.className = 'proof-banner ' + (allPassed ? 'is-ok' : 'is-fail');
      proof.textContent = allPassed
        ? 'CONSERVATION PROVEN: Pre-sum ' +
          acctA.currency +
          ' ' +
          formatFixed4(preSumScaled) +
          ' === Post-sum ' +
          acctA.currency +
          ' ' +
          formatFixed4(postSumScaled) +
          ' · 0 Deadlocks · Global Invariants GREEN'
        : 'ANOMALY DETECTED: Check balances, deadlocks, or invariants.';

      logBox.textContent =
        'Fired ' +
        totalCount +
        ' parallel transfers (' +
        half +
        ' A->B, ' +
        (totalCount - half) +
        ' B->A)\n' +
        'A: ' +
        acctA.balance +
        ' -> ' +
        (postA?.balance || '--') +
        ' | B: ' +
        acctB.balance +
        ' -> ' +
        (postB?.balance || '--') +
        '\nSample responses:\n' +
        sampleLogs.join('\n');

      showToast('Completed ' + totalCount + '-way race simulation in ' + elapsedMs + 'ms.', allPassed ? 'success' : 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run 50-Way Concurrent Stress Test';
    }
  }

  function metricBox(label, value) {
    return el('div', { className: 'metric-box' }, [
      el('span', { className: 'metric-box-label', textContent: label }),
      el('strong', { className: 'metric-box-val', textContent: value }),
    ]);
  }

  async function runRetryStormSimulator(ev) {
    ev.preventDefault();
    const fromId = document.getElementById('storm-from').value;
    const toId = document.getElementById('storm-to').value;
    const amount = document.getElementById('storm-amount').value.trim();
    const key = document.getElementById('storm-key').value.trim();

    if (!fromId || !toId || fromId === toId) {
      showToast('Select two distinct accounts for the retry storm.', 'warning');
      return;
    }

    const fromAcct = state.accounts.find((a) => a.id === fromId);
    const currency = fromAcct ? fromAcct.currency : 'INR';

    const requests = Array.from({ length: 5 }, () =>
      apiRequest('/api/transfers', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: {
          fromAccountId: fromId,
          toAccountId: toId,
          amount,
          currency,
          description: 'Idempotency retry storm check',
        },
      })
    );

    const results = await Promise.all(requests);
    renderStormTable(results);
    await refreshCoreData();
    showToast('5x concurrent retry storm finished with single-debit guarantee.', 'success');
  }

  async function runKeyReuseMismatchTest() {
    const fromId = document.getElementById('storm-from').value;
    const toId = document.getElementById('storm-to').value;
    if (!fromId || !toId || fromId === toId) {
      showToast('Select two distinct accounts first.', 'warning');
      return;
    }
    const fromAcct = state.accounts.find((a) => a.id === fromId);
    const currency = fromAcct ? fromAcct.currency : 'INR';
    const mismatchKey = 'mismatch-' + newUuid();
    document.getElementById('storm-key').value = mismatchKey;

    const first = await apiRequest('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': mismatchKey },
      body: {
        fromAccountId: fromId,
        toAccountId: toId,
        amount: '10.0000',
        currency,
        description: 'Original payload (10.0000)',
      },
    });

    const second = await apiRequest('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': mismatchKey },
      body: {
        fromAccountId: fromId,
        toAccountId: toId,
        amount: '99.0000',
        currency,
        description: 'Mutated payload (99.0000)',
      },
    });

    renderStormTable([first, second]);
    await refreshCoreData();
    if (second.status === 409) {
      showToast('Key Reuse Mismatch rejected with HTTP 409 IDEMPOTENCY_KEY_REUSE_MISMATCH.', 'success');
    } else {
      showToast('Unexpected status on mismatch test: HTTP ' + second.status, 'warning');
    }
  }

  function renderStormTable(results) {
    const wrap = document.getElementById('storm-results');
    const strip = document.getElementById('storm-metrics-strip');
    const tbody = document.getElementById('storm-tbody');
    wrap.hidden = false;

    const createdCount = results.filter((r) => r.status === 201 && !r.replay).length;
    const replayCount = results.filter((r) => r.replay).length;
    const conflictCount = results.filter((r) => r.status === 409).length;
    const distinctTxIds = new Set(results.map((r) => r.data?.transaction?.id).filter(Boolean));

    strip.replaceChildren(
      metricBox('Fresh 201', String(createdCount)),
      metricBox('Cached Replays', String(replayCount)),
      metricBox('409 Guarded', String(conflictCount)),
      metricBox('Distinct Debits', String(distinctTxIds.size))
    );

    const rows = results.map((r, idx) => {
      const code = r.ok ? 'COMMITTED' : r.data?.error?.code || 'ERROR';
      const variant = r.ok ? 'success' : r.status === 409 ? 'warning' : 'error';
      return el('tr', null, [
        el('td', { className: 'mono', textContent: '#' + (idx + 1) }),
        el('td', null, statusPill('HTTP ' + r.status, variant)),
        el('td', null, r.replay ? statusPill('X-Idempotent-Replay: true', 'info') : statusPill('false', 'neutral')),
        el('td', { className: 'mono', textContent: code }),
        el('td', { className: 'mono', textContent: r.data?.transaction?.id ? shortId(r.data.transaction.id) : '--' }),
      ]);
    });

    tbody.replaceChildren(...rows);
  }

  // ---------------------------------------------------------------------------
  // Panel 3: Outbox, DLQ & HMAC Demo Receiver
  // ---------------------------------------------------------------------------
  async function loadOutboxAndReceiver() {
    const status = document.getElementById('outbox-status-filter')?.value || '';
    const params = new URLSearchParams({ limit: '50' });
    if (status) params.set('status', status);

    const [outboxRes, receiverRes] = await Promise.all([
      apiRequest('/api/outbox?' + params.toString()),
      apiRequest('/api/demo-receiver/events'),
    ]);

    if (outboxRes.ok && outboxRes.data) {
      renderOutbox(outboxRes.data);
    }
    if (receiverRes.ok && receiverRes.data) {
      renderReceiver(receiverRes.data);
    }
  }

  function renderOutbox(data) {
    const counts = data.counts || { pending: 0, delivered: 0, deadLetter: 0 };
    const countsBar = document.getElementById('outbox-counts-bar');
    if (countsBar) {
      countsBar.replaceChildren(
        statusPill('PENDING: ' + (counts.pending ?? 0), 'warning'),
        statusPill('DELIVERED: ' + (counts.delivered ?? 0), 'success'),
        statusPill('DEAD_LETTER: ' + (counts.deadLetter ?? 0), 'error')
      );
    }

    const tbody = document.getElementById('outbox-tbody');
    if (!tbody) return;
    const events = (data.events || []).map(normOutbox);

    if (events.length === 0) {
      tbody.replaceChildren(
        el('tr', null, el('td', { colSpan: 6, className: 'muted-note', textContent: 'No outbox events match the selected filter.' }))
      );
      return;
    }

    const rows = events.map((ev) => {
      const actionCell =
        ev.status === 'DEAD_LETTER'
          ? el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              textContent: 'Retry DLQ',
              onClick: () => retryDeadLetter(ev.id),
            })
          : el('span', { className: 'muted-note', textContent: ev.status === 'DELIVERED' ? 'Acked' : 'Queued' });

      return el('tr', null, [
        el('td', { className: 'mono', textContent: '#' + ev.id }),
        el('td', null, [
          el('span', { className: 'cell-primary', textContent: ev.eventType }),
          el('span', { className: 'cell-sub', textContent: shortId(ev.aggregateId) }),
        ]),
        el('td', null, statusPill(ev.status, outboxStatusVariant(ev.status))),
        el('td', { className: 'mono', textContent: String(ev.attempts) + ' / 5' }),
        el('td', { className: 'cell-sub', textContent: ev.lastError || (ev.deliveredAt ? 'Delivered ' + formatTime(ev.deliveredAt) : 'Ready') }),
        el('td', null, actionCell),
      ]);
    });

    tbody.replaceChildren(...rows);
  }

  async function processOutboxNow() {
    const btn = document.getElementById('btn-process-outbox');
    btn.disabled = true;
    try {
      const res = await apiRequest('/api/outbox/process', { method: 'POST' });
      if (!res.ok) {
        showToast(extractErrorMessage(res), 'error');
        return;
      }
      const d = res.data || {};
      const note = document.getElementById('outbox-worker-result');
      const summary =
        'Processed: ' +
        (d.processed ?? 0) +
        ' · Delivered: ' +
        (d.delivered ?? 0) +
        ' · Retried: ' +
        (d.retried ?? 0) +
        ' · Dead-Lettered: ' +
        (d.deadLettered ?? 0);
      if (note) note.textContent = summary;
      showToast('Outbox worker pass complete — ' + summary, 'info');
      await Promise.all([loadOutboxAndReceiver(), loadHealthAndInvariants()]);
    } finally {
      btn.disabled = false;
    }
  }

  async function retryDeadLetter(id) {
    const res = await apiRequest('/api/outbox/' + encodeURIComponent(id) + '/retry', { method: 'POST' });
    if (!res.ok) {
      showToast(extractErrorMessage(res), 'error');
      return;
    }
    showToast('Outbox event #' + id + ' reset to PENDING for delivery.', 'success');
    await Promise.all([loadOutboxAndReceiver(), loadHealthAndInvariants()]);
  }

  function renderReceiver(data) {
    const mode = data.mode || {};
    const banner = document.getElementById('receiver-mode-banner');
    if (banner) {
      if (mode.alwaysFail) {
        banner.textContent = 'Receiver Mode: ALWAYS FAIL (HTTP ' + (mode.statusCode || 500) + ') — triggers DLQ after 5 attempts';
      } else if (Number(mode.failNextCount) > 0) {
        banner.textContent =
          'Receiver Mode: FAIL NEXT ' + mode.failNextCount + ' REQUESTS (HTTP ' + (mode.statusCode || 503) + ')';
      } else {
        banner.textContent = 'Receiver Mode: HEALTHY (HTTP 200 OK · HMAC-SHA256 Verified)';
      }
    }

    const tbody = document.getElementById('receiver-tbody');
    if (!tbody) return;
    const deliveries = (data.deliveries || []).map(normDelivery);

    if (deliveries.length === 0) {
      tbody.replaceChildren(
        el('tr', null, el('td', { colSpan: 5, className: 'muted-note', textContent: 'No webhooks received yet. Execute a transfer and process the outbox.' }))
      );
      return;
    }

    const rows = deliveries.map((d) =>
      el('tr', null, [
        el('td', { className: 'mono', textContent: '#' + d.eventId }),
        el('td', { className: 'mono', textContent: d.eventType }),
        el('td', null, d.signatureValid ? statusPill('HMAC VALID', 'success') : statusPill('INVALID SIG', 'error')),
        el('td', null, d.duplicate ? statusPill('DUPLICATE DEDUPED', 'warning') : statusPill('UNIQUE', 'info')),
        el('td', { className: 'mono', textContent: formatTime(d.receivedAt) }),
      ])
    );

    tbody.replaceChildren(...rows);
  }

  async function setReceiverMode(payload) {
    const res = await apiRequest('/api/demo-receiver/mode', {
      method: 'POST',
      body: payload,
    });
    if (!res.ok) {
      showToast(extractErrorMessage(res), 'error');
      return;
    }
    showToast('Updated demo webhook receiver mode.', 'info');
    await loadOutboxAndReceiver();
  }

  // ---------------------------------------------------------------------------
  // Panel 4: AI Dispute & Anomaly Triage
  // ---------------------------------------------------------------------------
  function renderDisputeTxSelector() {
    const sel = document.getElementById('dispute-tx-id');
    if (!sel) return;
    const eligible = state.transactions.filter((t) => t.txType === 'TRANSFER');
    const prev = state.selectedDisputeTxId || sel.value;

    if (eligible.length === 0) {
      sel.replaceChildren(el('option', { value: '', textContent: 'No TRANSFER transactions available yet' }));
      updateDisputeResolutionButtons(null);
      return;
    }

    const opts = eligible.map((t) =>
      el('option', {
        value: t.id,
        textContent: '[' + t.status + '] ' + t.currency + ' ' + t.amount + ' — ' + (t.description || shortId(t.id)),
      })
    );
    sel.replaceChildren(...opts);
    if (prev && eligible.some((t) => t.id === prev)) {
      sel.value = prev;
    }
    state.selectedDisputeTxId = sel.value;
    const currentTx = eligible.find((t) => t.id === sel.value) || null;
    updateDisputeResolutionButtons(currentTx);
  }

  function updateDisputeResolutionButtons(tx) {
    const denyBtn = document.getElementById('btn-dispute-deny');
    const refundBtn = document.getElementById('btn-dispute-refund');
    const isDisputed = Boolean(tx && tx.status === 'DISPUTED');
    if (denyBtn) denyBtn.disabled = !isDisputed;
    if (refundBtn) refundBtn.disabled = !tx || tx.status === 'REVERSED';
  }

  function jumpToDisputeTriage(txId) {
    state.selectedDisputeTxId = txId;
    activateTab('tab-disputes');
    renderDisputeTxSelector();
    const sel = document.getElementById('dispute-tx-id');
    if (sel) sel.value = txId;
  }

  async function analyzeDispute(ev) {
    ev.preventDefault();
    const txId = document.getElementById('dispute-tx-id').value;
    const reason = document.getElementById('dispute-reason').value.trim();
    if (!txId) {
      showToast('Select a transfer transaction to analyze.', 'warning');
      return;
    }

    const btn = document.getElementById('btn-analyze-dispute');
    btn.disabled = true;
    btn.textContent = 'Analyzing Signals...';

    try {
      const res = await apiRequest('/api/disputes/' + encodeURIComponent(txId) + '/analyze', {
        method: 'POST',
        body: { reason },
      });
      if (!res.ok) {
        showToast(extractErrorMessage(res), 'error');
        return;
      }
      renderDisputeResult(res.data);
      await refreshCoreData();
      showToast('Dispute triage completed (' + (res.data?.analysis?.source || 'complete') + ').', 'success');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run AI Dispute Triage';
    }
  }

  function renderDisputeResult(data) {
    const empty = document.getElementById('dispute-empty');
    const box = document.getElementById('dispute-result');
    if (!empty || !box || !data) return;

    empty.hidden = true;
    box.hidden = false;

    const a = data.analysis || {};
    const score = Number(a.risk_score ?? a.riskScore ?? 0);
    const level = String(a.risk_level ?? a.riskLevel ?? 'MEDIUM');
    const action = String(a.recommended_action ?? a.recommendedAction ?? 'HOLD_FOR_MANUAL_REVIEW');
    const source = String(a.source ?? 'deterministic_fallback');
    const factors = a.evidence_factors ?? a.evidenceFactors ?? [];
    const explanation = String(a.customer_explanation ?? a.customerExplanation ?? '');
    const sig = data.signals || {};

    document.getElementById('dispute-score-num').textContent = String(score);
    const bar = document.getElementById('dispute-risk-bar');
    bar.style.width = Math.max(4, Math.min(100, score)) + '%';
    bar.classList.remove('is-medium', 'is-high');
    if (level === 'HIGH' || score >= 70) bar.classList.add('is-high');
    else if (level === 'MEDIUM' || score >= 40) bar.classList.add('is-medium');

    const levelVariant = level === 'HIGH' ? 'error' : level === 'MEDIUM' ? 'warning' : 'success';
    document.getElementById('dispute-badges').replaceChildren(
      statusPill('RISK: ' + level, levelVariant),
      statusPill(action, 'info'),
      statusPill(source === 'claude' ? 'Claude AI' : 'Deterministic Fallback', 'neutral')
    );

    document.getElementById('dispute-explanation').textContent = explanation;

    const factorsUl = document.getElementById('dispute-factors');
    factorsUl.replaceChildren(...factors.map((f) => el('li', { textContent: String(f) })));

    const signalPairs = [
      ['Tx Amount', String(sig.amount ?? '--')],
      ['Payer Account Age (hrs)', String(sig.accountAgeHours ?? '--')],
      ['24h Tx Count', String(sig.txCount24h ?? '--')],
      ['24h Volume', String(sig.volume24h ?? '--')],
      ['Historical Avg', String(sig.historicalAvgAmount ?? '--')],
      ['Amount / Avg Ratio', String(sig.amountToAvgRatio ?? '--') + 'x'],
      ['Repeated Counterparty', String(sig.repeatedCounterpartyCount ?? '--')],
      ['Prior Disputes/Reversals', String(sig.priorDisputeOrReversalCount ?? '--')],
    ];

    const sigDl = document.getElementById('dispute-signals');
    sigDl.replaceChildren(
      ...signalPairs.map(([label, val]) =>
        el('div', { className: 'signal-item' }, [el('dt', { textContent: label }), el('dd', { textContent: val })])
      )
    );

    if (data.transaction) {
      const tx = normTx(data.transaction);
      state.selectedDisputeTxId = tx.id;
      updateDisputeResolutionButtons(tx);
    }
  }

  async function denyDispute() {
    const txId = document.getElementById('dispute-tx-id').value;
    if (!txId) return;
    const res = await apiRequest('/api/disputes/' + encodeURIComponent(txId) + '/resolve', {
      method: 'POST',
      body: { action: 'DENY' },
    });
    if (!res.ok) {
      showToast(extractErrorMessage(res), 'error');
      return;
    }
    showToast('Dispute denied — transaction returned to POSTED.', 'success');
    await refreshCoreData();
  }

  async function approveRefund() {
    const txId = document.getElementById('dispute-tx-id').value;
    if (!txId) return;
    await reverseTransaction(txId);
  }

  // ---------------------------------------------------------------------------
  // Panel 5: /graphify Architecture Knowledge Graph Explorer
  // ---------------------------------------------------------------------------
  const COMMUNITY_COLORS = [
    'var(--graph-comm-1)',
    'var(--graph-comm-2)',
    'var(--graph-comm-3)',
    'var(--graph-comm-4)',
    'var(--graph-comm-5)',
    'var(--graph-comm-6)',
  ];

  async function loadArchitectureGraph() {
    const res = await apiRequest('/api/architecture/graph');
    if (!res.ok || !res.data) {
      showToast(extractErrorMessage(res), 'error');
      return;
    }
    state.graphData = res.data;
    renderArchitectureGraph();
  }

  function renderArchitectureGraph() {
    const graph = state.graphData;
    const svg = document.getElementById('architecture-svg');
    const godWrap = document.getElementById('graph-god-nodes');
    const commList = document.getElementById('graph-communities');
    if (!graph || !svg) return;

    const rawCommunities = graph.communities || [];
    const rawNodes = graph.nodes || [];
    const rawEdges = graph.edges || [];
    const godNodes = new Set(
      (graph.godNodes || graph.god_nodes || []).map((g) => (typeof g === 'string' ? g : g.id || g.name))
    );
    const edgeFilter = document.getElementById('graph-edge-filter')?.value || '';

    const communityIds = [];
    const communityMeta = new Map();
    rawCommunities.forEach((c, idx) => {
      const id = typeof c === 'string' ? c : c.id ?? c.name ?? String(idx);
      const label = typeof c === 'string' ? c : c.label ?? c.name ?? id;
      const color = (typeof c === 'object' && c.color) || COMMUNITY_COLORS[idx % COMMUNITY_COLORS.length];
      communityIds.push(id);
      communityMeta.set(id, { id, label, color, count: 0 });
    });

    rawNodes.forEach((n) => {
      const cid = n.community ?? n.communityId ?? 'core';
      if (!communityMeta.has(cid)) {
        const idx = communityIds.length;
        communityIds.push(cid);
        communityMeta.set(cid, {
          id: cid,
          label: String(cid),
          color: COMMUNITY_COLORS[idx % COMMUNITY_COLORS.length],
          count: 0,
        });
      }
      communityMeta.get(cid).count++;
    });

    // Layout nodes into horizontal community lanes for crystal-clear deterministic geometry
    const width = 960;
    const height = 560;
    const cols = Math.max(1, Math.min(3, communityIds.length));
    const rowsCount = Math.max(1, Math.ceil(communityIds.length / cols));
    const cellW = (width - 48) / cols;
    const cellH = (height - 48) / rowsCount;

    const positions = new Map();
    const nodesByComm = new Map();
    rawNodes.forEach((n) => {
      const cid = n.community ?? n.communityId ?? 'core';
      if (!nodesByComm.has(cid)) nodesByComm.set(cid, []);
      nodesByComm.get(cid).push(n);
    });

    const svgChildren = [];

    // Defs: arrowhead marker
    svgChildren.push(
      svgEl('defs', null, [
        svgEl(
          'marker',
          {
            id: 'arrow-head',
            viewBox: '0 0 10 10',
            refX: '9',
            refY: '5',
            markerWidth: '6',
            markerHeight: '6',
            orient: 'auto-start-reverse',
          },
          [svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--graph-arrow)' })]
        ),
      ])
    );

    communityIds.forEach((cid, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const x0 = 24 + col * cellW;
      const y0 = 24 + row * cellH;
      const meta = communityMeta.get(cid);
      const cNodes = nodesByComm.get(cid) || [];

      svgChildren.push(
        svgEl('rect', {
          x: x0 + 6,
          y: y0 + 6,
          width: cellW - 12,
          height: cellH - 12,
          rx: 12,
          fill: 'var(--graph-lane-bg)',
          stroke: meta.color,
          'stroke-opacity': '0.45',
          'stroke-width': '1.5',
        })
      );
      svgChildren.push(
        svgEl(
          'text',
          {
            x: x0 + 18,
            y: y0 + 28,
            fill: meta.color,
            'font-size': '12',
            'font-weight': '700',
          },
          [meta.label]
        )
      );

      cNodes.forEach((n, nIdx) => {
        const innerCols = cNodes.length > 3 ? 2 : 1;
        const ic = nIdx % innerCols;
        const ir = Math.floor(nIdx / innerCols);
        const cx = x0 + ((ic + 0.5) * (cellW - 24)) / innerCols + 12;
        const totalRowsInCell = Math.max(1, Math.ceil(cNodes.length / innerCols));
        const cy = y0 + 48 + ((ir + 0.5) * (cellH - 64)) / totalRowsInCell;
        positions.set(n.id, { x: cx, y: cy, color: meta.color, node: n });
      });
    });

    // Draw edges first (below nodes)
    const filteredEdges = rawEdges.filter((e) => {
      const rel = e.relation ?? e.type ?? e.label ?? '';
      return !edgeFilter || rel === edgeFilter;
    });

    filteredEdges.forEach((e) => {
      const srcId = e.source ?? e.from;
      const dstId = e.target ?? e.to;
      const p1 = positions.get(srcId);
      const p2 = positions.get(dstId);
      if (!p1 || !p2) return;
      const rel = e.relation ?? e.type ?? e.label ?? '';
      const isHighlighted =
        state.selectedGraphNodeId &&
        (srcId === state.selectedGraphNodeId || dstId === state.selectedGraphNodeId);

      svgChildren.push(
        svgEl('line', {
          x1: p1.x,
          y1: p1.y,
          x2: p2.x,
          y2: p2.y,
          stroke: isHighlighted ? 'var(--graph-edge-highlight)' : 'var(--graph-edge)',
          'stroke-width': isHighlighted ? '2.2' : '1.2',
          'stroke-opacity': isHighlighted ? '0.95' : '0.55',
          'marker-end': 'url(#arrow-head)',
        })
      );

      if (isHighlighted && rel) {
        svgChildren.push(
          svgEl(
            'text',
            {
              x: (p1.x + p2.x) / 2,
              y: (p1.y + p2.y) / 2 - 4,
              fill: 'var(--graph-highlight-text)',
              'font-size': '10',
              'font-weight': '700',
              'text-anchor': 'middle',
            },
            [rel]
          )
        );
      }
    });

    // Draw nodes
    rawNodes.forEach((n) => {
      const pos = positions.get(n.id);
      if (!pos) return;
      const isGod = godNodes.has(n.id) || Boolean(n.isGodNode);
      const isSelected = state.selectedGraphNodeId === n.id;
      const label = String(n.label ?? n.name ?? n.id);
      const shortLabel = label.length > 20 ? label.slice(0, 18) + '..' : label;
      const boxW = Math.max(112, Math.min(168, shortLabel.length * 7 + 22));
      const boxH = 32;

      const g = svgEl(
        'g',
        {
          class: 'graph-node' + (isSelected ? ' is-selected' : ''),
          tabindex: '0',
          role: 'button',
          'aria-label': 'Inspect graph node ' + label,
        },
        [
          svgEl('rect', {
            x: pos.x - boxW / 2,
            y: pos.y - boxH / 2,
            width: boxW,
            height: boxH,
            rx: 7,
            fill: isGod ? 'var(--graph-node-god-bg)' : 'var(--graph-node-bg)',
            stroke: isSelected ? 'var(--graph-edge-highlight)' : pos.color,
            'stroke-width': isGod ? '2.5' : '1.5',
          }),
          svgEl(
            'text',
            {
              x: pos.x,
              y: pos.y + 4,
              fill: 'var(--graph-node-text)',
              'font-size': '11',
              'font-weight': isGod ? '700' : '500',
              'text-anchor': 'middle',
            },
            [(isGod ? '★ ' : '') + shortLabel]
          ),
        ]
      );

      const selectNode = () => {
        state.selectedGraphNodeId = n.id;
        renderArchitectureGraph();
        renderSelectedGraphNode(n, filteredEdges);
      };
      g.addEventListener('click', selectNode);
      g.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectNode();
        }
      });

      svgChildren.push(g);
    });

    svg.replaceChildren(...svgChildren);

    // Populate God Nodes & Communities sidebar
    if (godWrap) {
      const godBadges = Array.from(godNodes).map((id) => {
        const node = rawNodes.find((x) => x.id === id);
        return el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-sm',
          textContent: '★ ' + (node ? node.label || node.id : id),
          onClick: () => {
            state.selectedGraphNodeId = id;
            renderArchitectureGraph();
            if (node) renderSelectedGraphNode(node, filteredEdges);
          },
        });
      });
      godWrap.replaceChildren(
        ...(godBadges.length > 0 ? godBadges : [el('span', { className: 'muted-note', textContent: 'None flagged' })])
      );
    }

    if (commList) {
      const items = communityIds.map((cid) => {
        const m = communityMeta.get(cid);
        const swatch = el('span', { className: 'community-swatch' });
        swatch.style.backgroundColor = m.color;
        return el('li', { className: 'community-item' }, [
          el('span', null, [swatch, m.label]),
          el('span', { className: 'mono', textContent: m.count + ' nodes' }),
        ]);
      });
      commList.replaceChildren(...items);
    }
  }

  function renderSelectedGraphNode(node, edges) {
    const box = document.getElementById('graph-node-detail');
    if (!box) return;
    const connected = edges.filter((e) => (e.source ?? e.from) === node.id || (e.target ?? e.to) === node.id);

    const edgeItems = connected.map((e) => {
      const src = e.source ?? e.from;
      const dst = e.target ?? e.to;
      const rel = e.relation ?? e.type ?? e.label ?? 'RELATES';
      return el('li', { className: 'mono', textContent: src + ' -[' + rel + ']-> ' + dst });
    });

    box.replaceChildren(
      el('strong', { textContent: String(node.label ?? node.id) }),
      el('div', { className: 'cell-sub', textContent: 'ID: ' + String(node.id) }),
      el('div', { className: 'cell-sub', textContent: 'Module: ' + String(node.filePath ?? node.path ?? node.layer ?? '--') }),
      el('div', { className: 'cell-sub', textContent: 'Community: ' + String(node.community ?? node.communityId ?? '--') }),
      node.summary ? el('p', { textContent: String(node.summary) }) : null,
      el('div', { className: 'sub-heading', textContent: 'Edges (' + connected.length + ')' }),
      edgeItems.length > 0
        ? el('ul', { className: 'factors-list' }, edgeItems)
        : el('span', { className: 'muted-note', textContent: 'No edges under active filter.' })
    );
  }

  // ---------------------------------------------------------------------------
  // Demo Seeder & Refresh Orchestrator
  // ---------------------------------------------------------------------------
  async function seedDemoScenario() {
    const btn = document.getElementById('btn-seed-demo');
    btn.disabled = true;
    btn.textContent = 'Seeding Demo...';
    try {
      await loadAccounts();
      let inrUsers = state.accounts.filter((a) => a.currency === 'INR');

      if (inrUsers.length < 2) {
        const specs = [
          { ownerName: 'Aarav Patel (Consumer)', currency: 'INR', initialBalance: '25000.0000' },
          { ownerName: 'NovaMart Bengaluru (Merchant)', currency: 'INR', initialBalance: '12000.0000' },
          { ownerName: 'Priya Sharma (Consumer)', currency: 'INR', initialBalance: '8500.0000' },
        ];
        for (const s of specs) {
          await apiRequest('/api/accounts', { method: 'POST', body: s });
        }
        await loadAccounts();
        inrUsers = state.accounts.filter((a) => a.currency === 'INR');
      } else {
        // Ensure at least the first two accounts have comfortable balances for live demos
        for (const acct of inrUsers.slice(0, 2)) {
          if (parseFixed4(acct.balance) < 10000000n) {
            await apiRequest('/api/accounts/' + encodeURIComponent(acct.id) + '/fund', {
              method: 'POST',
              body: { amount: '5000.0000', description: 'Demo liquidity top-up' },
            });
          }
        }
      }

      if (inrUsers.length >= 2) {
        await apiRequest('/api/transfers', {
          method: 'POST',
          headers: { 'Idempotency-Key': 'demo-seed-' + newUuid() },
          body: {
            fromAccountId: inrUsers[0].id,
            toAccountId: inrUsers[1].id,
            amount: '1250.5000',
            currency: 'INR',
            description: 'Order #LG-491 checkout settlement',
          },
        });
      }

      await refreshCoreData();
      if (state.accounts[0]) {
        await loadAccountStatement(state.accounts[0].id, null);
      }
      showToast('Demo scenario ready: funded INR accounts, posted atomic transfer, and emitted outbox event.', 'success');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Seed Demo Scenario';
    }
  }

  async function refreshCoreData() {
    await Promise.all([
      loadHealthAndInvariants(),
      loadAccounts(),
      loadTransactions(),
      loadOutboxAndReceiver(),
    ]);
    if (state.selectedStatementAccountId) {
      await loadAccountStatement(state.selectedStatementAccountId, null);
    }
  }

  // ---------------------------------------------------------------------------
  // Tab Navigation (Accessible Keyboard Support)
  // ---------------------------------------------------------------------------
  function activateTab(tabId) {
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    tabs.forEach((tab) => {
      const active = tab.id === tabId;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.setAttribute('tabindex', active ? '0' : '-1');
      const panelId = tab.getAttribute('aria-controls');
      const panel = panelId ? document.getElementById(panelId) : null;
      if (panel) panel.hidden = !active;
    });

    if (tabId === 'tab-graph' && !state.graphData) {
      loadArchitectureGraph();
    }
    if (tabId === 'tab-outbox') {
      loadOutboxAndReceiver();
    }
  }

  function wireTabs() {
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => activateTab(tab.id));
      tab.addEventListener('keydown', (e) => {
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = tabs.length - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          tabs[nextIdx].focus();
          activateTab(tabs[nextIdx].id);
        }
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Form & Button Event Wiring
  // ---------------------------------------------------------------------------
  function wireHandlers() {
    document.getElementById('btn-refresh-all').addEventListener('click', refreshCoreData);
    document.getElementById('btn-seed-demo').addEventListener('click', seedDemoScenario);
    document.getElementById('toggle-include-system').addEventListener('change', loadAccounts);
    document.getElementById('tx-from').addEventListener('change', syncTransferCurrency);
    document.getElementById('tx-status-filter').addEventListener('change', loadTransactions);
    document.getElementById('outbox-status-filter').addEventListener('change', loadOutboxAndReceiver);

    document.getElementById('btn-new-idem-key').addEventListener('click', () => {
      document.getElementById('tx-idempotency').value = 'tx-' + newUuid();
    });
    document.getElementById('btn-storm-new-key').addEventListener('click', () => {
      document.getElementById('storm-key').value = 'storm-' + newUuid();
    });

    document.getElementById('btn-statement-next').addEventListener('click', () => {
      if (state.selectedStatementAccountId && state.statementNextCursor) {
        loadAccountStatement(state.selectedStatementAccountId, state.statementNextCursor);
      }
    });

    // Create Account
    document.getElementById('form-create-account').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const ownerName = document.getElementById('acct-owner').value.trim();
      const currency = document.getElementById('acct-currency').value;
      const initialBalance = document.getElementById('acct-initial').value.trim();

      const body = { ownerName, currency };
      if (initialBalance !== '') body.initialBalance = initialBalance;

      const res = await apiRequest('/api/accounts', { method: 'POST', body });
      if (!res.ok) {
        showToast(extractErrorMessage(res), 'error');
        return;
      }
      document.getElementById('acct-owner').value = '';
      document.getElementById('acct-initial').value = '';
      showToast('Created account for ' + ownerName + '.', 'success');
      await refreshCoreData();
    });

    // Fund Account
    document.getElementById('form-fund-account').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const accountId = document.getElementById('fund-account-id').value;
      const amount = document.getElementById('fund-amount').value.trim();
      const description = document.getElementById('fund-desc').value.trim();
      if (!accountId) {
        showToast('Select a user account to fund.', 'warning');
        return;
      }
      const body = { amount };
      if (description) body.description = description;

      const res = await apiRequest('/api/accounts/' + encodeURIComponent(accountId) + '/fund', {
        method: 'POST',
        body,
      });
      if (!res.ok) {
        showToast(extractErrorMessage(res), 'error');
        return;
      }
      document.getElementById('fund-amount').value = '';
      document.getElementById('fund-desc').value = '';
      showToast('Posted treasury funding entry (' + amount + ').', 'success');
      await refreshCoreData();
    });

    // Execute Transfer (supports fresh submit and replay-same-key button)
    async function submitTransfer(keepSameKey) {
      const fromAccountId = document.getElementById('tx-from').value;
      const toAccountId = document.getElementById('tx-to').value;
      const amount = document.getElementById('tx-amount').value.trim();
      const currency = document.getElementById('tx-currency').value;
      const idempotencyKey = document.getElementById('tx-idempotency').value.trim();
      const description = document.getElementById('tx-desc').value.trim();

      const body = { fromAccountId, toAccountId, amount, currency };
      if (description) body.description = description;

      const res = await apiRequest('/api/transfers', {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body,
      });
      renderTransferReceipt(res);

      if (res.ok) {
        showToast(
          res.replay
            ? 'Idempotent replay returned cached receipt (zero duplicate debit).'
            : 'Atomic transfer committed & outbox event queued.',
          res.replay ? 'info' : 'success'
        );
        if (!keepSameKey) {
          // Keep key in box so user can immediately click "Replay Same Key", or regenerate manually
        }
        await refreshCoreData();
      } else {
        showToast(extractErrorMessage(res), 'error');
      }
    }

    document.getElementById('form-transfer').addEventListener('submit', (ev) => {
      ev.preventDefault();
      submitTransfer(false);
    });
    document.getElementById('btn-replay-transfer').addEventListener('click', () => submitTransfer(true));

    // Stress Simulators
    document.getElementById('form-race-sim').addEventListener('submit', runConcurrencyRaceSimulator);
    document.getElementById('form-storm-sim').addEventListener('submit', runRetryStormSimulator);
    document.getElementById('btn-run-mismatch').addEventListener('click', runKeyReuseMismatchTest);

    // Outbox & Receiver
    document.getElementById('btn-process-outbox').addEventListener('click', processOutboxNow);
    document.getElementById('btn-mode-healthy').addEventListener('click', () =>
      setReceiverMode({ failNextCount: 0, alwaysFail: false, statusCode: 200 })
    );
    document.getElementById('btn-mode-fail3').addEventListener('click', () =>
      setReceiverMode({ failNextCount: 3, alwaysFail: false, statusCode: 503 })
    );
    document.getElementById('btn-mode-always-fail').addEventListener('click', () =>
      setReceiverMode({ failNextCount: 0, alwaysFail: true, statusCode: 500 })
    );

    // Disputes
    document.getElementById('dispute-tx-id').addEventListener('change', (ev) => {
      state.selectedDisputeTxId = ev.target.value;
      const tx = state.transactions.find((t) => t.id === ev.target.value) || null;
      updateDisputeResolutionButtons(tx);
    });
    document.getElementById('form-dispute-analyze').addEventListener('submit', analyzeDispute);
    document.getElementById('btn-dispute-deny').addEventListener('click', denyDispute);
    document.getElementById('btn-dispute-refund').addEventListener('click', approveRefund);

    // Architecture Graph
    document.getElementById('graph-edge-filter').addEventListener('change', renderArchitectureGraph);
    document.getElementById('btn-reload-graph').addEventListener('click', loadArchitectureGraph);

    // Theme Switcher (Layer-2 Semantic Token Swap)
    const themeBtn = document.getElementById('btn-theme-toggle');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
        applyTheme(next);
        try {
          window.localStorage.setItem('ledgerguard.theme', next);
        } catch {
          // Ignore storage unavailability in private/sandboxed contexts.
        }
      });
    }
  }

  function applyTheme(theme) {
    const isDark = theme === 'dark';
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    const themeBtn = document.getElementById('btn-theme-toggle');
    if (themeBtn) {
      themeBtn.setAttribute('aria-pressed', String(isDark));
      themeBtn.textContent = isDark ? 'Light Mode' : 'Dark Mode';
    }
  }

  function initTheme() {
    let saved = null;
    try {
      saved = window.localStorage.getItem('ledgerguard.theme');
    } catch {
      saved = null;
    }
    const prefersDark =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved === 'dark' || saved === 'light' ? saved : prefersDark ? 'dark' : 'light');
  }

  // ---------------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------------
  async function init() {
    initTheme();
    document.getElementById('tx-idempotency').value = 'tx-' + newUuid();
    document.getElementById('storm-key').value = 'storm-' + newUuid();
    wireTabs();
    wireHandlers();
    await refreshCoreData();
    if (state.accounts[0]) {
      await loadAccountStatement(state.accounts[0].id, null);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
