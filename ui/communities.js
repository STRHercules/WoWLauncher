'use strict';
// Communities: persistent groups with text channels, roles, invitations and moderation. All rules are enforced
// by the social service; this screen only hides actions the signed-in player's role cannot use.
(() => {
  const RANK = { owner: 4, admin: 3, moderator: 2, member: 1 };
  const state = { list: [], invites: [], activeId: null, detail: null, channelId: null, messages: [], hasMore: false, sending: false, timer: null };
  let serial = 0;

  const visible = () => !$('#communitiesSection').hidden;
  const call = (op, params = {}) => accountRequest('/api/v2/social/communities/op', { method: 'POST', body: { op, ...params } });
  const guard = (fn) => async (...args) => {
    try { await fn(...args); } catch (error) { showToast(String(error.message || error), 5000); }
  };
  function h(tag, props, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (key === 'value') node.value = value;
      else if (key === 'checked') node.checked = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return node;
  }
  const clear = (node) => node.replaceChildren();
  const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = (iso) => new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
  const myRole = () => state.detail?.role || 'member';
  const can = (minimum) => RANK[myRole()] >= RANK[minimum];

  // ---- small dialogs -------------------------------------------------------
  function dialog(title, body, actions) {
    return new Promise((resolve) => {
      const box = h('dialog', { class: 'cm-dialog' });
      const buttons = h('div', { class: 'cm-dialog-actions' });
      box.append(h('h3', { text: title }), body, buttons);
      buttons.append(...actions(box, resolve));
      box.addEventListener('close', () => { box.remove(); resolve(null); });
      document.body.append(box);
      box.showModal();
    });
  }
  function askForm(title, fields, confirm = 'Save') {
    const inputs = {};
    const form = h('form', { class: 'cm-form' }, fields.map((f) => {
      const input = f.options
        ? h('select', {}, f.options.map(([value, label]) => h('option', { value, text: label, selected: value === f.value })))
        : f.multiline ? h('textarea', { rows: 3, maxlength: f.max || 300 }) : h('input', { type: f.type || 'text', maxlength: f.max || 80, placeholder: f.placeholder || '' });
      if (!f.options) input.value = f.value ?? '';
      inputs[f.name] = input;
      return h('label', {}, h('span', { text: f.label }), input, f.hint ? h('small', { text: f.hint }) : null);
    }));
    return dialog(title, form, (box, resolve) => {
      const ok = h('button', { type: 'button', class: 'primary', text: confirm, onclick: () => { resolve(Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value]))); box.close(); } });
      form.addEventListener('submit', (event) => { event.preventDefault(); ok.click(); });
      return [h('button', { type: 'button', text: 'Cancel', onclick: () => box.close() }), ok];
    }).then((value) => value);
  }
  function confirmBox(title, text, confirm = 'Confirm') {
    return dialog(title, h('p', { text }), (box, resolve) => [
      h('button', { type: 'button', text: 'Cancel', onclick: () => box.close() }),
      h('button', { type: 'button', class: 'primary', text: confirm, onclick: () => { resolve(true); box.close(); } }),
    ]);
  }

  // ---- list and rooms --------------------------------------------------------
  async function refresh() {
    if (!accountSession()) {
      state.list = []; state.invites = []; state.detail = null;
      renderAll();
      return;
    }
    const data = await call('cList');
    state.list = data.communities;
    state.invites = data.invites;
    if (state.activeId && !state.list.some((c) => c.id === state.activeId)) { state.activeId = null; state.detail = null; }
    if (!state.activeId && state.list.length) state.activeId = state.list[0].id;
    if (state.activeId) {
      state.detail = await call('cGet', { id: state.activeId });
      if (!state.detail.channels.some((c) => c.id === state.channelId)) state.channelId = state.detail.channels[0]?.id ?? null;
    }
    renderAll();
  }
  async function selectCommunity(id) {
    state.activeId = id;
    state.channelId = null;
    state.messages = [];
    state.detail = await call('cGet', { id });
    state.channelId = state.detail.channels[0]?.id ?? null;
    renderAll();
    await loadMessages();
  }
  async function selectChannel(id) {
    state.channelId = id;
    state.messages = [];
    renderAll();
    await loadMessages();
  }
  async function loadMessages() {
    if (!state.activeId || !state.channelId) return;
    const page = await call('cHistory', { id: state.activeId, channelId: state.channelId, limit: 50 });
    state.messages = page.messages;
    state.hasMore = page.hasMore;
    renderMessages(true);
    await markRead();
  }
  async function loadOlder() {
    const first = state.messages[0];
    if (!first) return;
    const page = await call('cHistory', { id: state.activeId, channelId: state.channelId, before: first.id, limit: 50 });
    state.messages = [...page.messages, ...state.messages];
    state.hasMore = page.hasMore;
    renderMessages(false);
  }
  async function fetchNew() {
    if (!state.activeId || !state.channelId) return;
    const last = state.messages.at(-1)?.id ?? 0;
    const page = await call('cHistory', { id: state.activeId, channelId: state.channelId, since: last, limit: 100 });
    const fresh = page.messages.filter((m) => !state.messages.some((x) => x.id === m.id));
    if (!fresh.length) return;
    const box = $('#cmMessages');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    state.messages.push(...fresh);
    renderMessages(atBottom);
    // Someone we have not seen joined; refresh the roster.
    const known = new Set(state.detail?.members.map((m) => m.tag));
    if (fresh.some((m) => !known.has(m.from) && m.from !== accountSession()?.username)) {
      state.detail = await call('cGet', { id: state.activeId });
      renderRoom();
    }
    if (visible()) await markRead();
  }
  async function markRead() {
    const last = state.messages.at(-1)?.id;
    if (!last || !visible()) return;
    await call('cRead', { id: state.activeId, channelId: state.channelId, cursor: last }).catch(() => {});
    const community = state.list.find((c) => c.id === state.activeId);
    const channel = community?.channels.find((c) => c.id === state.channelId);
    if (channel) { channel.unread = 0; renderList(); updateBadge(); }
  }
  async function send() {
    const input = $('#cmInput');
    const body = input.value.trim();
    if (!body || state.sending || !state.channelId) return;
    state.sending = true;
    try {
      const { message } = await call('cSend', { id: state.activeId, channelId: state.channelId, body, requestId: `cm_${Date.now().toString(36)}_${++serial}` });
      input.value = '';
      input.style.height = '';
      if (!state.messages.some((m) => m.id === message.id)) state.messages.push(message);
      renderMessages(true);
      playChatSound?.('outgoing');
    } finally {
      state.sending = false;
    }
  }

  // ---- rendering -------------------------------------------------------------
  function updateBadge() {
    const total = state.list.reduce((sum, c) => sum + c.channels.reduce((s, ch) => s + (ch.unread || 0), 0), 0) + state.invites.length;
    const badge = $('#communitiesBadge');
    badge.hidden = total === 0;
    badge.textContent = total > 99 ? '99+' : String(total || '');
  }
  function renderList() {
    const list = $('#cmList');
    clear(list);
    for (const c of state.list) {
      const unread = c.channels.reduce((s, ch) => s + (ch.unread || 0), 0);
      list.append(h('button', { type: 'button', class: `cm-item${c.id === state.activeId ? ' is-active' : ''}`, onclick: guard(() => selectCommunity(c.id)) },
        h('span', { class: 'cm-avatar', text: c.name.slice(0, 2).toUpperCase() }),
        h('span', { class: 'cm-item-copy' }, h('strong', { text: c.name }), h('small', { text: `${c.memberCount} member${c.memberCount === 1 ? '' : 's'} · ${c.role}` })),
        unread ? h('span', { class: 'cm-unread', text: unread > 99 ? '99+' : String(unread) }) : null));
    }
    if (!state.list.length) list.append(h('p', { class: 'cm-hint', text: accountSession() ? 'You are not in any community yet.' : 'Sign in to use communities.' }));
    const invites = $('#cmInvites');
    invites.hidden = !state.invites.length;
    clear(invites);
    for (const invite of state.invites)
      invites.append(h('div', { class: 'cm-invite' }, h('span', {}, h('strong', { text: invite.name }), h('small', { text: `Invited by ${invite.from}` })),
        h('span', { class: 'cm-invite-actions' },
          h('button', { type: 'button', text: 'Join', class: 'primary', onclick: guard(async () => { await call('cInviteRespond', { id: invite.communityId, accept: true }); state.activeId = invite.communityId; await refresh(); await loadMessages(); }) }),
          h('button', { type: 'button', text: 'Decline', onclick: guard(async () => { await call('cInviteRespond', { id: invite.communityId, accept: false }); await refresh(); }) }))));
  }
  function renderRoom() {
    const detail = state.detail;
    $('#cmEmpty').hidden = !!detail;
    $('#cmRoom').hidden = !detail;
    $('#cmMembersPane').hidden = !detail;
    if (!detail) return;
    $('#cmName').textContent = detail.name;
    $('#cmDescription').textContent = detail.description;
    $('#cmNotify').value = detail.notify;
    $('#cmSettings').hidden = false;
    const channels = $('#cmChannels');
    clear(channels);
    for (const ch of detail.channels)
      channels.append(h('button', { type: 'button', class: `cm-channel${ch.id === state.channelId ? ' is-active' : ''}`, onclick: guard(() => selectChannel(ch.id)) },
        `# ${ch.name}`, ch.unread && ch.id !== state.channelId ? h('span', { class: 'cm-unread', text: String(ch.unread) }) : null));
    const channel = detail.channels.find((c) => c.id === state.channelId);
    $('#cmTopic').textContent = channel?.topic || '';
    $('#cmTopic').hidden = !channel?.topic;
    const writable = channel && RANK[myRole()] >= RANK[channel.postRole];
    $('#cmInput').disabled = !writable;
    $('#cmSend').disabled = !writable;
    $('#cmInput').placeholder = writable ? `Message #${channel?.name ?? ''}` : `Only ${channel?.postRole}s and above can post here`;
    renderMembers();
  }
  function renderMessages(stickToBottom) {
    const box = $('#cmMessages');
    const keep = box.scrollHeight - box.scrollTop;
    clear(box);
    if (state.hasMore) box.append(h('button', { type: 'button', class: 'cm-older', text: 'Load older messages', onclick: guard(loadOlder) }));
    let lastAuthor = '', lastTime = 0, lastDay = '';
    for (const m of state.messages) {
      const stamp = Date.parse(m.createdAt);
      if (day(m.createdAt) !== lastDay) { box.append(h('div', { class: 'cm-day', text: day(m.createdAt) })); lastDay = day(m.createdAt); lastAuthor = ''; }
      const mine = m.from === accountSession()?.username;
      const grouped = m.from === lastAuthor && stamp - lastTime < 5 * 60_000;
      const removable = mine || can('moderator');
      const row = h('div', { class: `cm-message${mine ? ' is-mine' : ''}${grouped ? ' is-grouped' : ''}` },
        grouped ? null : h('div', { class: 'cm-meta' }, h('strong', { text: m.displayName }), h('small', { text: mine ? 'you' : m.from }), h('time', { text: time(m.createdAt) })),
        h('div', { class: 'cm-body', text: m.body }),
        removable ? h('button', { type: 'button', class: 'cm-delete', title: 'Delete message', 'aria-label': 'Delete message', text: '×', onclick: guard(async () => {
          if (!(await confirmBox('Delete this message?', 'It is removed for everyone in the community.', 'Delete'))) return;
          await call('cMessageDelete', { id: state.activeId, messageId: m.id });
          state.messages = state.messages.filter((x) => x.id !== m.id);
          renderMessages(false);
        }) }) : null);
      box.append(row);
      lastAuthor = m.from; lastTime = stamp;
    }
    if (!state.messages.length) box.append(h('p', { class: 'cm-hint', text: 'No messages yet. Say hello.' }));
    box.scrollTop = stickToBottom ? box.scrollHeight : box.scrollHeight - keep;
  }
  function renderMembers() {
    const pane = $('#cmMembers');
    clear(pane);
    const members = [...state.detail.members].sort((a, b) => RANK[b.role] - RANK[a.role] || a.displayName.localeCompare(b.displayName));
    $('#cmMembersTitle').textContent = `Members · ${members.length}`;
    const me = accountSession()?.username;
    for (const m of members) {
      const self = m.tag === me;
      const actions = memberActions(m, self);
      pane.append(h('div', { class: 'cm-member' },
        h('span', { class: 'cm-avatar small', text: m.displayName.slice(0, 2).toUpperCase() }),
        h('span', { class: 'cm-member-copy' }, h('strong', { text: self ? `${m.displayName} (you)` : m.displayName }), h('small', { text: m.tag })),
        h('span', { class: `cm-role role-${m.role}`, text: m.role }), m.muted ? h('span', { class: 'cm-role role-muted', text: 'muted' }) : null,
        actions.length ? h('button', { type: 'button', class: 'cm-more', 'aria-label': `Actions for ${m.displayName}`, text: '⋯', onclick: (event) => showMenu(event.currentTarget, m, actions) }) : null));
    }
  }

  // ---- member actions --------------------------------------------------------
  function memberActions(member, self) {
    if (self) return [];
    const mine = RANK[myRole()];
    const theirs = RANK[member.role];
    const out = [];
    const below = mine > theirs;
    if (below && mine >= RANK.moderator) {
      out.push([member.muted ? 'Unmute' : 'Mute for 1 hour', () => call('cMute', { id: state.activeId, tag: member.tag, minutes: member.muted ? 0 : 60 })]);
      out.push(['Remove from community', async () => { if (await confirmBox('Remove member?', `${member.displayName} can rejoin with an invite.`, 'Remove')) await call('cKick', { id: state.activeId, tag: member.tag }); }]);
    }
    if (below && mine >= RANK.admin) {
      for (const role of ['admin', 'moderator', 'member'])
        if (role !== member.role && RANK[role] < mine) out.push([`Make ${role}`, () => call('cRole', { id: state.activeId, tag: member.tag, role })]);
      out.push(['Ban', async () => { if (await confirmBox('Ban member?', `${member.displayName} is removed and cannot rejoin until unbanned.`, 'Ban')) await call('cBan', { id: state.activeId, tag: member.tag }); }]);
    }
    if (myRole() === 'owner') out.push(['Make owner', async () => { if (await confirmBox('Transfer ownership?', `${member.displayName} becomes the owner and you become an admin.`, 'Transfer')) await call('cTransfer', { id: state.activeId, tag: member.tag }); }]);
    return out;
  }
  function showMenu(anchor, member, actions) {
    document.querySelector('.cm-menu')?.remove();
    const rect = anchor.getBoundingClientRect();
    const menu = h('div', { class: 'cm-menu', role: 'menu' }, actions.map(([label, run]) => h('button', { type: 'button', role: 'menuitem', text: label, onclick: guard(async () => {
      menu.remove();
      await run();
      state.detail = await call('cGet', { id: state.activeId });
      renderAll();
    }) })));
    menu.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - actions.length * 36 - 20)}px`;
    menu.style.left = `${Math.max(8, rect.right - 190)}px`;
    document.body.append(menu);
    setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 0);
  }

  // ---- management dialog -----------------------------------------------------
  async function manage() {
    const detail = state.detail;
    if (!detail) return;
    const body = h('div', { class: 'cm-manage' });
    const rebuild = async () => {
      state.detail = await call('cGet', { id: state.activeId });
      state.list = (await call('cList')).communities;
      renderAll();
      paint();
    };
    const section = (title, ...nodes) => h('section', {}, h('h4', { text: title }), ...nodes);
    const paint = () => {
      const d = state.detail;
      clear(body);
      if (can('moderator')) {
        const code = h('input', { readonly: true, class: 'cm-code', placeholder: 'Create a code to share' });
        body.append(section('Invite people',
          h('div', { class: 'cm-row' }, code, h('button', { type: 'button', text: 'New code', onclick: guard(async () => {
            const r = await call('cInviteCreate', { id: d.id, maxUses: 10, hours: 24 });
            code.value = r.code;
            try { await navigator.clipboard.writeText(r.code); showToast('Invite code copied. It works 10 times for 24 hours.'); } catch { showToast('Invite code created.'); }
          }) })),
          h('div', { class: 'cm-row' }, h('input', { id: 'cmInviteTag', placeholder: 'Name#123456' }), h('button', { type: 'button', text: 'Invite by tag', onclick: guard(async () => {
            await call('cInviteTag', { id: d.id, tag: $('#cmInviteTag').value });
            $('#cmInviteTag').value = '';
            showToast('Invitation sent.');
          }) }))));
      }
      if (can('admin')) {
        const name = h('input', { value: d.name, maxlength: 40 });
        const desc = h('input', { value: d.description, maxlength: 300 });
        body.append(section('Details', h('div', { class: 'cm-row' }, name, desc, h('button', { type: 'button', text: 'Save', onclick: guard(async () => { await call('cUpdate', { id: d.id, name: name.value, description: desc.value }); await rebuild(); }) }))));
        body.append(section('Channels',
          d.channels.map((ch) => h('div', { class: 'cm-row cm-channel-row' }, h('span', { text: `# ${ch.name}` }), h('small', { text: `post: ${ch.postRole}` }),
            h('button', { type: 'button', text: 'Edit', onclick: guard(async () => {
              const v = await askForm(`Edit #${ch.name}`, [{ name: 'name', label: 'Name', value: ch.name }, { name: 'topic', label: 'Topic', value: ch.topic, max: 120 },
                { name: 'postRole', label: 'Who can post', value: ch.postRole, options: [['member', 'Everyone'], ['moderator', 'Moderators and above'], ['admin', 'Admins and above']] }]);
              if (v) { await call('cChannelUpdate', { id: d.id, channelId: ch.id, ...v }); await rebuild(); }
            }) }),
            h('button', { type: 'button', text: 'Delete', disabled: d.channels.length < 2, onclick: guard(async () => {
              if (!(await confirmBox(`Delete #${ch.name}?`, 'Its messages are removed for everyone.', 'Delete'))) return;
              await call('cChannelDelete', { id: d.id, channelId: ch.id });
              if (state.channelId === ch.id) state.channelId = null;
              await rebuild();
            }) }))),
          h('button', { type: 'button', text: '+ Add channel', onclick: guard(async () => {
            const v = await askForm('New channel', [{ name: 'name', label: 'Name', placeholder: 'raids', hint: 'Lowercase letters, numbers and dashes.' }, { name: 'topic', label: 'Topic', max: 120 },
              { name: 'postRole', label: 'Who can post', value: 'member', options: [['member', 'Everyone'], ['moderator', 'Moderators and above'], ['admin', 'Admins and above']] }], 'Create');
            if (v) { await call('cChannelCreate', { id: d.id, ...v }); await rebuild(); }
          }) })));
      }
      const danger = [];
      if (d.role === 'owner') danger.push(h('button', { type: 'button', class: 'danger', text: 'Delete community', onclick: guard(async () => {
        if (!(await confirmBox(`Delete ${d.name}?`, 'All channels and messages are removed for everyone. This cannot be undone.', 'Delete'))) return;
        await call('cDelete', { id: d.id });
        state.activeId = null; state.detail = null;
        box.close();
        await refresh();
      }) }));
      else danger.push(h('button', { type: 'button', class: 'danger', text: 'Leave community', onclick: guard(async () => {
        if (!(await confirmBox(`Leave ${d.name}?`, 'You will need a new invite to come back.', 'Leave'))) return;
        await call('cLeave', { id: d.id });
        state.activeId = null; state.detail = null;
        box.close();
        await refresh();
      }) }));
      body.append(section('Your membership', h('div', { class: 'cm-row' }, danger)));
    };
    paint();
    const box = h('dialog', { class: 'cm-dialog wide' }, h('h3', { text: `Manage ${detail.name}` }), body, h('div', { class: 'cm-dialog-actions' }, h('button', { type: 'button', text: 'Close', onclick: () => box.close() })));
    box.addEventListener('close', () => box.remove());
    document.body.append(box);
    box.showModal();
  }

  function renderAll() {
    renderList();
    renderRoom();
    updateBadge();
  }

  // ---- events and lifecycle --------------------------------------------------
  function onEvent(event) {
    const data = event.data || {};
    if (event.type === 'community_message') {
      const here = visible() && data.communityId === state.activeId && data.channelId === state.channelId;
      if (here) fetchNew().catch(() => {});
      else {
        refresh().catch(() => {});
        if (!event.missed && !data.own) { playChatSound?.('incoming'); showToast(`${data.community} · #${data.channel}: new message from ${data.from}`); }
      }
    } else if (event.type === 'community_invite') {
      refresh().catch(() => {});
      if (!event.missed) { playChatSound?.('incoming'); showToast(`${data.from} invited you to ${data.name}.`); }
    } else if (event.type === 'community_removed') {
      refresh().catch(() => {});
      if (!event.missed) showToast(`You are no longer in ${data.name}.`);
    }
  }
  async function open() {
    await refresh();
    if (state.activeId && state.channelId) await loadMessages();
    if (!state.timer) state.timer = setInterval(() => { if (accountSession() && appState.authenticated) refresh().catch(() => {}); }, 45000);
  }

  $('#cmCreate').addEventListener('click', guard(async () => {
    const v = await askForm('Create a community', [{ name: 'name', label: 'Name', max: 40 }, { name: 'description', label: 'Description (optional)', max: 300, multiline: true }], 'Create');
    if (!v) return;
    const created = await call('cCreate', v);
    state.activeId = created.id;
    await refresh();
    await loadMessages();
  }));
  $('#cmJoin').addEventListener('click', guard(async () => {
    const v = await askForm('Join a community', [{ name: 'code', label: 'Invite code', max: 40 }], 'Join');
    if (!v) return;
    const joined = await call('cJoin', { code: v.code });
    state.activeId = joined.id;
    await refresh();
    await loadMessages();
  }));
  $('#cmSettings').addEventListener('click', guard(manage));
  $('#cmNotify').addEventListener('change', guard(async () => {
    await call('cNotify', { id: state.activeId, mode: $('#cmNotify').value });
    showToast('Notification setting saved.');
  }));
  $('#cmComposer').addEventListener('submit', (event) => { event.preventDefault(); guard(send)(); });
  $('#cmInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); guard(send)(); }
  });
  $('#cmInput').addEventListener('input', () => {
    const input = $('#cmInput');
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  });

  window.communities = { open, onEvent, refresh, state };
})();
