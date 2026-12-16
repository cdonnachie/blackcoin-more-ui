'use strict';
// Wallet tab: creating the wallet, receiving with a QR code, sending, key export and import,
// encryption and unlock. Every change goes through /api/wallet/<action>. Passphrases and keys
// live only in the fields and are cleared after use.
(function () {
  const $ = (id) => document.getElementById(id);
  // Longer than this is "until the node restarts" (the page asks for about three years)
  const UNTIL_RESTART = 50_000_000;

  async function post(action, body = {}) {
    try {
      const res = await fetch(`api/wallet/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    } catch {
      return { error: 'The dashboard cannot reach its server.' };
    }
  }

  function say(el, text, kind = '') {
    el.className = kind ? `small ${kind}` : 'small';
    el.textContent = text;
  }

  // The form's buttons are disabled while its request runs, so a second press sends nothing
  async function busy(form, fn) {
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach((b) => { b.disabled = true; });
    try { return await fn(); } finally { buttons.forEach((b) => { b.disabled = false; }); }
  }

  function update(w) {
    const on = w.enabled && w.exists;
    $('new-address').disabled = !on;
    const enc = on ? w.encryption : null;
    const badge = $('enc-state');
    badge.className = `state ${enc === 'none' ? 'state-unknown' : enc ? 'state-available' : ''}`;
    badge.textContent = { none: 'Not encrypted', locked: 'Locked', unlocked: 'Unlocked', staking: 'Unlocked for staking' }[enc] || '';
    $('enc-none').hidden = enc !== 'none';
    $('enc-locked').hidden = enc !== 'locked';
    $('enc-unlocked').hidden = enc !== 'unlocked' && enc !== 'staking';
    $('change-pass').hidden = !enc || enc === 'none';
    // Signing asks for the passphrase unless the wallet is fully unlocked; staking-only cannot sign
    document.querySelectorAll('#tab-wallet .needs-pass').forEach((l) => { l.hidden = enc !== 'locked' && enc !== 'staking'; });
    $('send-form').querySelector('button').disabled = !on;
    $('key-form').querySelector('button').disabled = !on;
    $('import-form').querySelector('button').disabled = !on;
    if (enc === 'staking') {
      $('unlocked-note').textContent = 'Unlocked for staking only, until the node restarts: the wallet stakes, and sending or showing a key still asks for the passphrase. Locking it stops staking.';
    } else if (enc === 'unlocked') {
      const left = w.unlockedUntil - Date.now() / 1000;
      $('unlocked-note').textContent = left > UNTIL_RESTART
        ? 'Fully unlocked until the node restarts. Anything with the RPC password can spend from it until then.'
        : `Fully unlocked until ${new Date(w.unlockedUntil * 1000).toLocaleString()}. Anything with the RPC password can spend from it until then. After that it locks, and stops staking.`;
    }
  }

  // Creating the wallet
  $('create-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('create-msg');
    const pass = $('create-pass').value;
    if (pass && pass.length < 8) { say(msg, 'The passphrase needs at least 8 characters, or leave it empty.', 'bad'); return; }
    if (pass !== $('create-pass2').value) { say(msg, 'The two passphrases are not the same.', 'bad'); return; }
    busy(form, async () => {
      say(msg, 'Creating the wallet…');
      const r = await post('create', { passphrase: pass });
      if (r.error) { say(msg, r.error, 'bad'); return; }
      form.reset();
      say(msg, pass ? 'Created. It is locked: unlock it for staking on the Staking tab.' : 'Created.', 'ok');
      pollWallet();
      pollStaking();
    });
  });

  // Receive: a new address, or one from the list, with its QR code
  function showAddress(address) {
    $('receive-addr').textContent = address;
    $('receive-addr-row').hidden = false;
    const qr = $('receive-qr');
    qr.replaceChildren(window.qrSvg(address));
    qr.firstChild.setAttribute('role', 'img');
    qr.firstChild.setAttribute('aria-label', `QR code of ${address}`);
    qr.hidden = false;
  }

  $('new-address').addEventListener('click', async () => {
    const btn = $('new-address');
    btn.disabled = true;
    say($('receive-msg'), 'Asking the node…');
    const r = await post('address');
    btn.disabled = false;
    if (r.error) { say($('receive-msg'), r.error, 'bad'); return; }
    say($('receive-msg'), '');
    showAddress(r.address);
    pollWallet();
  });

  // Encryption
  $('encrypt-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('enc-msg');
    const pass = $('enc-pass').value;
    if (pass.length < 8) { say(msg, 'The passphrase needs at least 8 characters.', 'bad'); return; }
    if (pass !== $('enc-pass2').value) { say(msg, 'The two passphrases are not the same.', 'bad'); return; }
    busy(form, async () => {
      say(msg, 'Encrypting…');
      const r = await post('encrypt', { passphrase: pass });
      if (r.error) { say(msg, r.error, 'bad'); return; }
      form.reset();
      say(msg, 'Encrypted. The wallet is locked now and does not stake: unlock it for staking below or on the Staking tab. Back up its folder again, since earlier copies are not encrypted.', 'ok');
      pollWallet();
      pollStaking();
    });
  });

  $('unlock-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('enc-msg');
    const choice = $('unlock-for').value;
    const body = choice === 'staking'
      ? { passphrase: $('unlock-pass').value, staking: true }
      : { passphrase: $('unlock-pass').value, seconds: Number(choice) };
    busy(form, async () => {
      say(msg, 'Unlocking…');
      const r = await post('unlock', body);
      if (r.error) { say(msg, r.error, 'bad'); return; }
      $('unlock-pass').value = '';
      say(msg, choice === 'staking' ? 'Unlocked for staking.' : 'Unlocked.', 'ok');
      pollWallet();
      pollStaking();
    });
  });

  $('lock-now').addEventListener('click', async () => {
    const r = await post('lock');
    say($('enc-msg'), r.error || 'Locked. The wallet does not stake until it is unlocked again.', r.error ? 'bad' : 'ok');
    pollWallet();
    pollStaking();
  });

  $('change-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('enc-msg');
    const next = $('change-new').value;
    if (next.length < 8) { say(msg, 'The new passphrase needs at least 8 characters.', 'bad'); return; }
    if (next !== $('change-new2').value) { say(msg, 'The two new passphrases are not the same.', 'bad'); return; }
    busy(form, async () => {
      const r = await post('passphrase', { old: $('change-old').value, passphrase: next });
      if (r.error) { say(msg, r.error, 'bad'); return; }
      form.reset();
      $('change-pass').open = false;
      say(msg, 'Passphrase changed.', 'ok');
    });
  });

  // Send: Review asks the node for the fee without signing; Send then signs and sends that
  const explorerTx = (txid) => `https://chainz.cryptoid.info/blk/tx.dws?${txid}.htm`;
  const fmtAmount = (n) => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 8 })} BLK`;
  let pending = null; // what Review showed, sent as it is by Send

  function sendRequest() {
    const all = $('send-all').checked;
    return { address: $('send-to').value.trim(), amount: all ? undefined : $('send-amount').value.trim(), all };
  }

  function closeConfirm() {
    pending = null;
    $('send-confirm').hidden = true;
  }

  $('send-all').addEventListener('change', () => {
    $('send-amount').disabled = $('send-all').checked;
    closeConfirm();
  });
  ['send-to', 'send-amount'].forEach((id) => $(id).addEventListener('input', closeConfirm));

  $('send-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('send-msg');
    const req = sendRequest();
    if (!req.address) { say(msg, 'Enter the address to send to.', 'bad'); return; }
    if (!req.all && !req.amount) { say(msg, 'Enter an amount, or tick Everything.', 'bad'); return; }
    busy(form, async () => {
      say(msg, 'Working out the fee…');
      const q = await post('quote', req);
      if (q.error) { closeConfirm(); say(msg, q.error, 'bad'); return; }
      say(msg, '');
      pending = req;
      const about = q.estimate ? 'about ' : '';
      $('send-c-to').textContent = q.address;
      $('send-c-receives').textContent = `${about}${fmtAmount(q.receives)}`;
      $('send-c-fee').textContent = `${about}${fmtAmount(q.fee)}`;
      $('send-c-total').textContent = fmtAmount(q.estimate ? q.amount : q.amount + q.fee);
      $('send-confirm').hidden = false;
      $('send-go').focus();
    });
  });

  $('send-cancel').addEventListener('click', () => { closeConfirm(); say($('send-msg'), ''); });

  $('send-go').addEventListener('click', async () => {
    if (!pending) return;
    const msg = $('send-msg');
    const go = $('send-go');
    go.disabled = true;
    say(msg, 'Sending…');
    const r = await post('send', { ...pending, passphrase: $('send-pass').value });
    go.disabled = false;
    $('send-pass').value = '';
    if (r.error) { say(msg, r.error, 'bad'); return; }
    closeConfirm();
    $('send-form').reset();
    $('send-amount').disabled = false;
    msg.className = 'small ok';
    const link = document.createElement('a');
    link.href = explorerTx(r.txid);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.className = 'mono';
    link.textContent = r.txid;
    msg.replaceChildren(`Sent${r.fee != null ? `, fee ${fmtAmount(r.fee)}` : ''}. Transaction `, link);
    pollWallet();
  });

  // Key export: shown once, cleared on Hide, after two minutes, or when the section closes
  let keyTimer = null;
  function hideKey() {
    clearTimeout(keyTimer);
    $('key-value').textContent = '';
    $('key-out').hidden = true;
  }
  $('key-hide').addEventListener('click', hideKey);
  $('key-export').addEventListener('toggle', () => { if (!$('key-export').open) hideKey(); });

  $('key-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('key-msg');
    hideKey();
    if (!$('key-addr').value.trim()) { say(msg, 'Enter one of this wallet\'s addresses.', 'bad'); return; }
    if (!$('key-ok').checked) { say(msg, 'Tick the box to confirm first.', 'bad'); return; }
    busy(form, async () => {
      say(msg, '');
      const r = await post('key', { address: $('key-addr').value.trim(), passphrase: $('key-pass').value });
      $('key-pass').value = '';
      if (r.error) { say(msg, r.error, 'bad'); return; }
      $('key-ok').checked = false;
      $('key-value').textContent = r.key;
      $('key-out').hidden = false;
      say(msg, 'Hidden again in two minutes.');
      keyTimer = setTimeout(() => { hideKey(); say(msg, ''); }, 120000);
    });
  });

  // Key import: the node adds the key, then searches the chain for its coins in the background
  $('import-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const msg = $('import-msg');
    if (!$('import-key').value.trim()) { say(msg, 'Enter the private key.', 'bad'); return; }
    busy(form, async () => {
      say(msg, 'Adding the key…');
      const r = await post('import', { key: $('import-key').value.trim(), passphrase: $('import-pass').value });
      $('import-key').value = '';
      $('import-pass').value = '';
      if (r.error) { say(msg, r.error, 'bad'); return; }
      say(msg, 'Added. The node is now searching the chain for its coins; the progress shows above, under the balance.', 'ok');
      pollWallet();
    });
  });

  window.walletPanel = {
    update,
    showAddress(address) {
      showAddress(address);
      $('receive-addr-row').scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
    exportKey(address) {
      $('key-export').open = true;
      $('key-addr').value = address;
      $('key-export').scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
  };
})();
