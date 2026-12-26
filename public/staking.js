'use strict';
// Staking tab: whether the wallet stakes and, if not, why; unlock for staking; the switch; and
// the rewards. Uses fmtWeight, fmtBlk, fmtDuration, fmtInt, fmtAgo, pollStaking,
// explorerBlock and newTabLink from app.js.
(function () {
  const $ = (id) => document.getElementById(id);
  let last = null;

  // What the wallet is doing, in a word and a sentence, with what the page offers to change it
  function view(s) {
    const blk = (n) => fmtBlk(n);
    if (!s.enabled) {
      return { word: 'Switched off', kind: 'bad', short: 'Staking is switched off.', reason: 'Staking is switched off, so the wallet does not take part in making blocks.', toggle: true };
    }
    if (s.synced === false) {
      return { word: 'Waiting for the sync', kind: 'sync', short: 'Stakes once the node has caught up.', reason: 'The node stakes once it has caught up with the chain.', toggle: true };
    }
    if (s.encryption === 'locked') {
      return { word: 'Locked', kind: 'bad', short: 'Unlock the wallet for staking.', reason: 'The wallet is encrypted and locked, so it cannot stake. Unlock it for staking; it stays unlocked for staking until the node restarts.', unlock: true, toggle: true };
    }
    if (s.staking) {
      return {
        word: 'Staking',
        kind: 'ok',
        short: s.expectedTime ? `Expected to make a block about every ${fmtDuration(s.expectedTime)}.` : 'The wallet is staking.',
        reason: `The wallet is staking ${blk(s.weight / 1e8)}.${s.expectedTime ? ` At the network's current stake it can expect a reward about every ${fmtDuration(s.expectedTime)}; the real gaps vary a lot.` : ''}`,
        toggle: true,
      };
    }
    const held = (s.balance || 0) + (s.maturing || 0);
    if (!held) {
      return { word: 'Nothing to stake', kind: 'wait', short: 'Send BLK to this wallet to stake it.', reason: 'The wallet holds no BLK. Send some to one of its addresses on the Wallet tab; it stakes once those coins have 500 confirmations.', toggle: true };
    }
    if (s.reserve != null && s.reserve >= (s.balance || 0) && s.balance > 0) {
      return { word: 'All kept back', kind: 'wait', short: 'The whole balance is kept back from staking.', reason: `The setting to keep ${blk(s.reserve)} back from staking covers the whole balance. Lower it on the Settings tab.`, toggle: true };
    }
    // Blocks left to time, at the 64 s target spacing
    const left = (blocks) => `${fmtInt(blocks)} ${blocks === 1 ? 'block' : 'blocks'}, about ${fmtDuration(blocks * 64)}`;
    const m = s.maturity;
    let when = `New coins and fresh rewards wait about ${fmtDuration(s.stakeDepth * 64)}.`;
    if (m) {
      when = `${m.nextAmount < m.amount ? `The first ${blk(m.nextAmount)}` : 'They'} can stake in ${left(m.nextBlocks)}`;
      when += m.lastBlocks > m.nextBlocks ? `, and all ${blk(m.amount)} in ${left(m.lastBlocks)}.` : '.';
    }
    return {
      word: 'Waiting for coins to mature',
      kind: 'wait',
      short: m ? `Can stake in about ${fmtDuration(m.nextBlocks * 64)}.` : `Coins stake once they have ${fmtInt(s.stakeDepth)} confirmations.`,
      reason: `The wallet holds ${blk(held)}, but coins stake only once they have ${fmtInt(s.stakeDepth)} confirmations. ${when}`,
      toggle: true,
    };
  }
  window.stakingView = view;

  // Each block is a fresh draw, so time already spent staking does not shorten the wait. What can be
  // said is the chance of at least one reward within a stretch: 1 - e^(-t / expected).
  function chance(expected) {
    const pct = (t) => {
      const p = 100 * (1 - Math.exp(-t / expected));
      return p < 1 ? 'under 1%' : p > 99 ? 'over 99%' : `${Math.round(p)}%`;
    };
    return `${pct(86400)} in the next 24h, ${pct(7 * 86400)} in 7 days`;
  }
  window.stakingChance = chance;

  function say(el, text, kind = '') {
    el.className = kind ? `small ${kind}` : 'small';
    el.textContent = text;
  }

  async function post(action, body) {
    try {
      const res = await fetch(`api/wallet/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    } catch {
      return { error: 'The dashboard cannot reach its server.' };
    }
  }

  function rewardRow(r) {
    const tr = document.createElement('tr');
    const when = document.createElement('td');
    when.textContent = fmtAgo(r.time);
    when.title = new Date(r.time * 1000).toLocaleString();
    const block = document.createElement('td');
    block.className = 'num mono';
    if (r.height != null) block.append(newTabLink(explorerBlock(r.height), fmtInt(r.height)));
    else block.textContent = '–';
    const amount = document.createElement('td');
    amount.className = 'num mono';
    amount.textContent = fmtBlk(r.amount);
    const state = document.createElement('td');
    state.textContent = r.maturing ? `Maturing${r.confirmations != null ? `, ${fmtInt(r.confirmations)} of 500` : ''}` : 'Mature';
    tr.append(when, block, amount, state);
    return tr;
  }

  // How long the wallet has waited for a reward: from its last one, or from when its coins matured.
  // The time it was not staking (node stopped, wallet locked) is shown once there was any, as far
  // as the dashboard has counted it.
  const GAP_SHOWN = 300;
  function sinceText(s) {
    const el = $('st-since');
    $('st-since-label').textContent = s.start && !s.start.reward ? 'Since coins matured' : 'Since last reward';
    if (!s.start) { el.textContent = '–'; el.title = ''; return; }
    const now = Date.now() / 1000;
    let text = fmtDuration(now - s.start.from);
    let title = `Since ${new Date(s.start.from * 1000).toLocaleString()}`;
    const t = s.staked;
    if (t) {
      const span = now - t.tracked;
      const whole = t.tracked - s.start.from < 120;
      if (span - t.seconds >= GAP_SHOWN) text += whole ? `, staking ${fmtDuration(t.seconds)} of it` : `, staking ${fmtDuration(t.seconds)} of the last ${fmtDuration(span)}`;
      if (!whole) title += `. Time spent staking is counted from ${new Date(t.tracked * 1000).toLocaleString()}`;
    }
    el.textContent = text;
    el.title = title;
  }

  // The banner above everything, on every tab, while a wallet meant to stake is locked. It takes
  // the place of the Staking tab's own unlock form, so there is one passphrase box, not two.
  function banner(s) {
    const show = Boolean(s.wallet && s.enabled && s.encryption === 'locked');
    const was = !$('locked').hidden;
    $('locked').hidden = !show;
    if (!show && was) $('locked-pass').value = '';
    $('locked-why').textContent = s.synced === false
      ? 'It locks itself whenever the node restarts, which an app update or an Umbrel restart does. Unlock it now and it starts staking once the node has caught up; sending still asks for the passphrase.'
      : 'It locks itself whenever the node restarts, which an app update or an Umbrel restart does. Unlock it for staking to start again: sending still asks for the passphrase.';
    return show;
  }

  function update(s) {
    if (!s || s.state !== 'running') return;
    last = s;
    const locked = banner(s);
    $('st-nowallet').hidden = s.wallet;
    $('st-body').hidden = !s.wallet;
    if (!s.wallet) return;
    const v = view(s);
    $('st-dot').className = `dot ${v.kind === 'ok' ? 'ok' : v.kind === 'bad' ? 'bad' : v.kind === 'sync' ? 'sync' : ''}`;
    $('st-word').textContent = v.word;
    $('st-reason').textContent = locked ? 'The wallet is encrypted and locked, so it cannot stake. Unlock it for staking in the box at the top of the page; it stays unlocked for staking until the node restarts.' : v.reason;
    $('st-unlock-form').hidden = !v.unlock || locked;
    $('st-unlock-note').hidden = s.encryption !== 'staking';
    const toggle = $('st-toggle');
    toggle.hidden = !v.toggle;
    toggle.textContent = s.enabled ? 'Turn staking off' : 'Turn staking on';

    $('st-weight').textContent = fmtWeight(s.weight);
    $('st-netweight').textContent = s.netWeight ? fmtWeight(s.netWeight) : '–';
    $('st-share').textContent = s.netWeight && s.weight ? `${(100 * s.weight / s.netWeight).toPrecision(2)}%` : '–';
    $('st-expected').textContent = s.staking && s.expectedTime ? `about ${fmtDuration(s.expectedTime)}` : '–';
    $('st-chance').textContent = s.staking && s.expectedTime ? chance(s.expectedTime) : '–';
    $('st-yearly').textContent = yearlyText(s);
    sinceText(s);
    $('st-reserve').textContent = s.reserve == null ? '–' : s.reserve ? fmtBlk(s.reserve) : 'nothing';
    $('st-donation').textContent = s.donation == null ? '–' : `${s.donation}% of each reward${s.donation === 20 ? ' (Blackcoin More\'s default)' : ''}, set on the Settings tab`;
    $('st-weight-note').textContent = s.weight
      ? ''
      : 'Staking with counts the coins that can stake now: mature, and not kept back.';

    const r = s.rewards;
    $('st-day').textContent = fmtBlk(r.day);
    $('st-week').textContent = fmtBlk(r.week);
    $('st-month').textContent = fmtBlk(r.month);
    $('st-total').textContent = `${fmtBlk(r.total)} from ${fmtInt(r.count)} block${r.count === 1 ? '' : 's'}`;
    const notes = [];
    if (r.maturing) notes.push(`${fmtBlk(r.maturing)} still maturing.`);
    if (r.orphaned) notes.push(`${fmtInt(r.orphaned)} block${r.orphaned === 1 ? ' was' : 's were'} beaten by another at the same height and left no reward; that happens now and then.`);
    if (r.first) notes.push(`From the wallet's latest transactions, back to ${new Date(r.first * 1000).toLocaleDateString()}. Amounts are after the development fund's share.`);
    $('st-rewards-note').textContent = notes.join(' ');
    if (r.recent.length) $('st-rows').replaceChildren(...r.recent.map(rewardRow));
    else {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'muted';
      td.textContent = 'No rewards yet.';
      tr.append(td);
      $('st-rows').replaceChildren(tr);
    }
  }

  // Both unlock forms, the banner's and the Staking tab's, do the same thing
  function unlockForm(form, pass, msg) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button');
      btn.disabled = true;
      say(msg, 'Unlocking…');
      const r = await post('unlock', { passphrase: pass.value, staking: true });
      btn.disabled = false;
      pass.value = '';
      // The banner goes once the wallet is unlocked, so its success is said on the Staking tab too
      say(r.error ? msg : $('st-msg'), r.error || 'Unlocked for staking.', r.error ? 'bad' : 'ok');
      if (!r.error) say($('locked-msg'), '');
      pollStaking();
    });
  }
  unlockForm($('st-unlock-form'), $('st-pass'), $('st-msg'));
  unlockForm($('locked-form'), $('locked-pass'), $('locked-msg'));

  $('st-toggle').addEventListener('click', async () => {
    if (!last) return;
    const btn = $('st-toggle');
    btn.disabled = true;
    const on = !last.enabled;
    const r = await post('staking', { on });
    btn.disabled = false;
    say($('st-msg'), r.error || (r.staking ? 'Staking switched on.' : 'Staking switched off.'), r.error ? 'bad' : 'ok');
    pollStaking();
  });

  $('st-go-wallet').addEventListener('click', () => document.querySelector('.tabs [data-tab="wallet"]').click());

  window.stakingPanel = { update };
})();
