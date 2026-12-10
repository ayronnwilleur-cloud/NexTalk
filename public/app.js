(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const state = { user: null, friends: [], requests: [], outgoing: [], communities: [], community: null, channel: null, dm: null, tab: 'online', socket: null, voice: null, peers: new Map(), muted: false, deafened: false, pendingImage: null, typingTimer: null };
  const landing = $('#landing');
  const client = $('#client');
  const toast = $('#toast');

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  }

  function notify(message) {
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => toast.classList.remove('show'), 2600);
  }

  function showLanding() {
    landing.classList.remove('hidden');
    client.classList.add('hidden');
    document.body.style.overflow = '';
  }

  function showClient() {
    landing.classList.add('hidden');
    client.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    renderSelf();
    connectSocket();
    loadInitial();
  }

  function renderSelf() {
    if (!state.user) return;
    $('#self-name').textContent = state.user.username;
    $('#self-status').textContent = (state.user.status || 'online').replace(/^./, (c) => c.toUpperCase());
    $('#self-initial').textContent = state.user.username[0].toUpperCase();
    const image = $('#self-avatar');
    image.src = state.user.avatar || '';
    image.style.display = state.user.avatar ? 'block' : 'none';
    $('#self-initial').style.display = state.user.avatar ? 'none' : 'grid';
    $('#self-status-dot').className = `status-online ${state.user.status === 'offline' ? 'presence-dot offline' : state.user.status === 'away' ? 'presence-dot away' : state.user.status === 'busy' ? 'presence-dot busy' : ''}`;
  }

  async function loadInitial() {
    try {
      const [friends, communities, conversations] = await Promise.all([
        api('/api/friends'), api('/api/communities'), api('/api/conversations')
      ]);
      Object.assign(state, friends, { communities: communities.communities });
      renderFriends();
      renderConversations(conversations.conversations);
      renderCommunities();
    } catch (error) { notify(error.message); }
  }

  function connectSocket() {
    if (state.socket?.connected) return;
    state.socket = io();
    state.socket.on('presence', (user) => {
      state.friends = state.friends.map((friend) => friend.id === user.id ? { ...friend, ...user } : friend);
      state.conversations = (state.conversations || []).map((friend) => friend.id === user.id ? { ...friend, ...user } : friend);
      state.members = (state.members || []).map((member) => member.id === user.id ? { ...member, ...user } : member);
      if (state.user.id === user.id) {
        state.user = { ...state.user, ...user };
        renderSelf();
      }
      renderFriends();
      renderMembers();
      renderConversations(state.conversations || []);
    });
    state.socket.on('message', ({ channelId, threadKey, message }) => {
      const selected = (state.channel && Number(channelId) === state.channel.id) ||
        (state.dm && threadKey === dmKey(state.user.id, state.dm.id));
      if (selected) appendMessage(message);
      if (message.author.id !== state.user.id) {
        loadConversations();
      }
    });
    state.socket.on('message-deleted', ({ id }) => $(`[data-message-id="${id}"]`)?.remove());
    state.socket.on('typing', ({ channelId, threadKey, user }) => {
      const selected = (state.channel && Number(channelId) === state.channel.id) ||
        (state.dm && threadKey === dmKey(state.user.id, state.dm.id));
      if (selected) {
        $('#typing-indicator').textContent = `${user.username} is typing…`;
        clearTimeout(state.typingTimer);
        state.typingTimer = setTimeout(() => { $('#typing-indicator').textContent = ''; }, 1800);
      }
    });
    state.socket.on('voice-peer', ({ userId, socketId }) => {
      if (state.voice && state.socket.id < socketId) createPeer(socketId, true);
      state.voiceUsers?.set(socketId, state.members?.find((user) => user.id === userId)?.username || `Member ${userId}`);
      renderVoiceParticipants();
      notify(`${userId === state.user.id ? 'You' : 'A member'} joined voice.`);
    });
    state.socket.on('voice-peers', (peers) => peers.forEach(({ socketId, user }) => {
      if (state.voice && state.socket.id < socketId) createPeer(socketId, true);
      else if (state.voice) createPeer(socketId, false);
      state.voiceUsers?.set(socketId, user.username);
      renderVoiceParticipants();
    }));
    state.socket.on('voice-signal', ({ from, signal }) => receiveSignal(from, signal));
    state.socket.on('voice-peer-left', ({ socketId }) => { closePeer(socketId); state.voiceUsers?.delete(socketId); renderVoiceParticipants(); });
    state.socket.on('voice-revoked', () => { leaveVoice(); notify('Your voice-channel permission changed.'); });
    state.socket.on('connect_error', () => notify('Live connection lost. Reconnecting…'));
  }

  async function loadConversations() {
    try {
      const data = await api('/api/conversations');
      state.conversations = data.conversations;
      renderConversations(data.conversations);
    } catch (error) { notify(error.message); }
  }

  function renderCommunities() {
    const root = $('#community-icons');
    root.replaceChildren();
    state.communities.forEach((community) => {
      const button = document.createElement('button');
      button.className = `community-mini${state.community?.id === community.id ? ' selected' : ''}`;
      button.title = community.name;
      if (community.icon) {
        const image = document.createElement('img');
        image.src = community.icon;
        image.alt = '';
        button.append(image);
      } else button.textContent = community.name[0]?.toUpperCase() || 'N';
      button.addEventListener('click', () => openCommunity(community.id));
      root.append(button);
    });
  }

  function renderConversations(conversations = state.conversations || state.friends) {
    const root = $('#conversation-list');
    root.replaceChildren();
    conversations.forEach((person) => {
      const button = document.createElement('button');
      button.className = `conversation-row${state.dm?.id === person.id ? ' active' : ''}`;
      const avatar = makeAvatar(person, true);
      const name = document.createElement('span');
      name.className = 'conversation-name';
      name.textContent = person.username;
      button.append(avatar, name);
      button.addEventListener('click', () => openDm(person));
      root.append(button);
    });
    $('#friend-count').textContent = state.friends.length;
  }

  function makeAvatar(user, small = false) {
    const avatar = document.createElement('span');
    avatar.className = small ? 'small-avatar' : 'message-avatar';
    if (user.avatar) {
      const image = document.createElement('img');
      image.src = user.avatar;
      image.alt = '';
      avatar.append(image);
    } else avatar.textContent = (user.username || '?')[0].toUpperCase();
    if (small) {
      const dot = document.createElement('i');
      dot.className = `presence-dot ${['away', 'busy', 'offline'].includes(user.status) ? user.status : ''}`;
      avatar.append(dot);
    }
    return avatar;
  }

  function renderFriends() {
    const root = $('#friends-content');
    root.replaceChildren();
    const title = document.createElement('div');
    title.className = 'friend-group-title';
    let rows = [];
    if (state.tab === 'pending') {
      title.textContent = `INCOMING REQUESTS — ${state.requests.length}`;
      root.append(title);
      state.requests.forEach((person) => root.append(friendCard(person, 'request')));
      if (state.outgoing.length) {
        const sentTitle = document.createElement('div');
        sentTitle.className = 'friend-group-title';
        sentTitle.textContent = `SENT REQUESTS — ${state.outgoing.length}`;
        root.append(sentTitle);
        state.outgoing.forEach((person) => root.append(friendCard(person, 'outgoing')));
      }
      if (!state.requests.length && !state.outgoing.length) root.append(empty('No pending friend requests.'));
      return;
    }
    rows = state.tab === 'online' ? state.friends.filter((friend) => friend.status !== 'offline') : state.friends;
    title.textContent = `${state.tab === 'online' ? 'ONLINE' : 'ALL FRIENDS'} — ${rows.length}`;
    root.append(title);
    rows.forEach((person) => root.append(friendCard(person, 'friend')));
    if (!rows.length) root.append(empty(state.tab === 'online' ? 'No friends are online right now.' : 'Your friends will show up here.'));
  }

  function empty(text) {
    const node = document.createElement('div');
    node.className = 'empty-state';
    node.textContent = text;
    return node;
  }

  function friendCard(person, kind) {
    const card = document.createElement('div');
    card.className = 'friend-card';
    card.append(makeAvatar(person, true));
    const info = document.createElement('div');
    info.className = 'friend-card-info';
    const name = document.createElement('strong');
    name.textContent = person.username;
    const status = document.createElement('small');
    status.textContent = kind === 'outgoing' ? 'Request sent' : (person.statusMessage || person.status || 'offline');
    info.append(name, status);
    card.append(info);
    const actions = document.createElement('div');
    actions.className = 'friend-actions';
    if (kind === 'request') {
      actions.append(actionButton('Accept', async () => {
        await api(`/api/friends/${person.friendshipId}/respond`, { method: 'POST', body: { action: 'accept' } });
        await refreshFriends();
      }), actionButton('Decline', async () => {
        await api(`/api/friends/${person.friendshipId}/respond`, { method: 'POST', body: { action: 'decline' } });
        await refreshFriends();
      }));
    } else if (kind === 'friend') {
      actions.append(actionButton('Message', () => openDm(person)), actionButton('Profile', () => showUserProfile(person)));
      const menu = document.createElement('button');
      menu.textContent = '•••';
      menu.title = 'More friend actions';
      menu.addEventListener('click', () => openFriendOptions(person));
      actions.append(menu);
    }
    card.append(actions);
    return card;
  }

  function actionButton(label, callback) {
    const button = document.createElement('button');
    button.textContent = label;
    button.addEventListener('click', () => Promise.resolve(callback()).catch((error) => notify(error.message)));
    return button;
  }

  async function refreshFriends() {
    Object.assign(state, await api('/api/friends'));
    renderFriends();
    renderConversations(state.conversations || state.friends);
  }

  function openFriendOptions(person) {
    openModal(`Friend options · ${person.username}`, `<p class="modal-copy">Manage your connection with ${escapeHtml(person.username)}.</p>`, [
      { label: 'View profile', action: () => showUserProfile(person) },
      { label: 'Remove friend', danger: true, action: async () => { await api(`/api/friends/${person.id}`, { method: 'DELETE' }); await refreshFriends(); showFriends(); } },
      { label: 'Block user', danger: true, action: async () => { await api(`/api/blocks/${person.id}`, { method: 'POST', body: {} }); await refreshFriends(); showFriends(); } }
    ]);
  }

  function renderCommunityChannels(data) {
    const community = data.community;
    state.community = { ...community, channels: data.channels, members: data.members };
    state.members = data.members;
    state.communities = state.communities.map((c) => c.id === community.id ? { ...c, ...community } : c);
    $('#friends-nav').classList.add('hidden');
    $('#community-nav').classList.remove('hidden');
    $('#active-community-name').textContent = community.name;
    const communityIcon = $('#active-community-icon');
    communityIcon.replaceChildren();
    if (community.icon) {
      const img = document.createElement('img');
      img.src = community.icon;
      img.alt = '';
      communityIcon.append(img);
    } else communityIcon.textContent = community.name[0]?.toUpperCase() || 'N';
    for (const [type, selector] of [['text', '#text-channels'], ['voice', '#voice-channels']]) {
      const root = $(selector);
      root.replaceChildren();
      data.channels.filter((channel) => channel.type === type).forEach((channel) => {
        const button = document.createElement('button');
        button.className = `channel-row${state.channel?.id === channel.id ? ' active' : ''}`;
        const glyph = document.createElement('span');
        glyph.className = 'channel-glyph';
        glyph.textContent = type === 'text' ? '#' : '◖';
        const name = document.createElement('span');
        name.textContent = channel.name;
        button.append(glyph, name);
        button.addEventListener('click', () => type === 'text' ? openChannel(channel) : toggleVoice(channel));
        root.append(button);
      });
    }
    const memberRoot = $('#community-member-list');
    memberRoot.replaceChildren();
    const label = document.createElement('div');
    label.className = 'section-title';
    label.textContent = `MEMBERS — ${data.members.length}`;
    memberRoot.append(label);
    data.members.slice(0, 8).forEach((member) => {
      const row = document.createElement('div');
      row.className = 'member-mini';
      row.append(makeAvatar(member, true));
      const name = document.createElement('span');
      name.textContent = member.username;
      row.append(name);
      memberRoot.append(row);
    });
    renderMembers(data.members);
    const channelPermissionButton = $('[data-action="channel-permissions"]');
    channelPermissionButton.classList.toggle('hidden', !(state.channel || state.selectedVoiceChannel) || !['owner', 'admin'].includes(data.members.find((member) => member.id === state.user.id)?.role));
    renderCommunities();
    $('#chat-title').textContent = community.name;
    $('#chat-subtitle').textContent = `${data.members.length} members · Your community`;
    $('#chat-title-icon').textContent = '◈';
    showWelcome();
  }

  async function openCommunity(id) {
    try {
      if (state.voice) leaveVoice();
      state.selectedVoiceChannel = null;
      const data = await api(`/api/communities/${id}`);
      state.channel = null;
      state.dm = null;
      renderCommunityChannels(data);
    } catch (error) { notify(error.message); }
  }

  function renderMembers(members) {
    if (!members) {
      members = state.community?.members || [];
      if (!members.length) return;
    }
    const online = members.filter((member) => member.status !== 'offline');
    const offline = members.filter((member) => member.status === 'offline');
    $('#members-heading').textContent = `ONLINE — ${online.length}`;
    $('#offline-heading').textContent = `OFFLINE — ${offline.length}`;
    for (const [selector, users] of [['#members-online', online], ['#members-offline', offline]]) {
      const root = $(selector);
      root.replaceChildren();
      users.forEach((person) => {
        const row = document.createElement('div');
        row.className = `member-row${person.status === 'offline' ? ' offline' : ''}`;
        row.append(makeAvatar(person, true));
        const name = document.createElement('span');
        name.textContent = person.username;
        row.append(name);
        row.addEventListener('click', () => showUserProfile(person));
        root.append(row);
      });
    }
  }

  function showFriends() {
    if (state.voice) leaveVoice();
    state.community = null;
    state.channel = null;
    state.selectedVoiceChannel = null;
    state.dm = null;
    $('#friends-nav').classList.remove('hidden');
    $('#community-nav').classList.add('hidden');
    $('#chat-title').textContent = 'Friends';
    $('#chat-title-icon').textContent = '♟';
    $('#chat-subtitle').textContent = 'Keep in touch with your people.';
    $('#friends-view').classList.remove('hidden');
    $('#message-view').classList.add('hidden');
    $('#welcome-view').classList.add('hidden');
    $('#members-panel').classList.add('hidden');
    $('[data-action="channel-permissions"]').classList.add('hidden');
    $('#friends-view').classList.remove('hidden');
    $$('.rail-button').forEach((button) => button.classList.remove('selected'));
    $$('.rail-button')[0]?.classList.add('selected');
    renderFriends();
    renderConversations();
  }

  function showWelcome() {
    $('#friends-view').classList.add('hidden');
    $('#message-view').classList.add('hidden');
    $('#welcome-view').classList.remove('hidden');
  }

  async function openChannel(channel) {
    if (state.voice) leaveVoice();
    state.channel = channel;
    state.selectedVoiceChannel = null;
    state.dm = null;
    state.socket?.emit('join-channel', channel.id);
    $('#chat-title').textContent = `# ${channel.name}`;
    $('#chat-title-icon').textContent = '#';
    $('#chat-subtitle').textContent = channel.description || state.community?.name || '';
    $('[data-action="channel-permissions"]').classList.toggle('hidden', !['owner', 'admin'].includes(state.members?.find((member) => member.id === state.user.id)?.role));
    $('#friends-view').classList.add('hidden');
    $('#welcome-view').classList.add('hidden');
    $('#message-view').classList.remove('hidden');
    $('#members-panel').classList.remove('hidden');
    $('#message-input').placeholder = `Message #${channel.name}`;
    $$('.channel-row', $('#text-channels')).forEach((button) => {
      button.classList.toggle('active', button.querySelector('span:last-child')?.textContent === channel.name);
    });
    try {
      const data = await api(`/api/messages?channelId=${channel.id}`);
      renderMessages(data.messages);
    } catch (error) { notify(error.message); }
  }

  async function openDm(person) {
    if (state.voice) leaveVoice();
    state.dm = person;
    state.channel = null;
    state.selectedVoiceChannel = null;
    $('[data-action="channel-permissions"]').classList.add('hidden');
    state.socket?.emit('join-dm', person.id);
    $('#friends-nav').classList.remove('hidden');
    $('#community-nav').classList.add('hidden');
    $('#chat-title').textContent = person.username;
    $('#chat-title-icon').textContent = '♟';
    $('#chat-subtitle').textContent = person.statusMessage || (person.status === 'offline' ? 'Offline' : 'Online');
    $('#friends-view').classList.add('hidden');
    $('#welcome-view').classList.add('hidden');
    $('#message-view').classList.remove('hidden');
    $('#members-panel').classList.add('hidden');
    $('#message-input').placeholder = `Message ${person.username}`;
    renderConversations();
    try {
      const data = await api(`/api/messages?userId=${person.id}`);
      renderMessages(data.messages);
    } catch (error) { notify(error.message); }
  }

  function renderMessages(messages) {
    const root = $('#message-list');
    root.replaceChildren();
    messages.forEach(appendMessage);
    root.scrollTop = root.scrollHeight;
  }

  function appendMessage(message) {
    const root = $('#message-list');
    if (!root || $(`[data-message-id="${message.id}"]`, root)) return;
    const row = document.createElement('article');
    row.className = 'message-row';
    row.dataset.messageId = message.id;
    row.append(makeAvatar(message.author));
    const body = document.createElement('div');
    body.className = 'message-body';
    const header = document.createElement('div');
    header.className = 'message-header';
    const name = document.createElement('strong');
    name.textContent = message.author.username;
    const time = document.createElement('time');
    time.dateTime = message.createdAt;
    const date = new Date(`${message.createdAt.replace(' ', 'T')}Z`);
    time.textContent = Number.isNaN(date.getTime()) ? '' : date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    header.append(name, time);
    if (message.author.id === state.user.id) {
      const del = document.createElement('button');
      del.className = 'delete-message';
      del.title = 'Delete your message';
      del.textContent = '×';
      del.addEventListener('click', async () => {
        try { await api(`/api/messages/${message.id}`, { method: 'DELETE' }); row.remove(); } catch (error) { notify(error.message); }
      });
      header.append(del);
    }
    body.append(header);
    if (message.content) {
      const text = document.createElement('div');
      text.className = 'message-text';
      text.textContent = message.content;
      body.append(text);
    }
    if (message.image) {
      const image = document.createElement('img');
      image.className = 'message-image';
      image.src = message.image;
      image.alt = 'Image attachment';
      image.loading = 'lazy';
      body.append(image);
    }
    row.append(body);
    root.append(row);
    root.scrollTop = root.scrollHeight;
  }

  function dmKey(a, b) { return `dm:${[Number(a), Number(b)].sort((x, y) => x - y).join(':')}`; }

  function openModal(title, content, actions = [], onSubmit = null) {
    const root = $('#modal-root');
    root.replaceChildren();
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    const box = document.createElement('section');
    box.className = 'modal';
    const head = document.createElement('div');
    head.className = 'modal-head';
    const heading = document.createElement('span');
    heading.textContent = title;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => root.replaceChildren());
    head.append(heading, close);
    const form = document.createElement('form');
    form.className = 'modal-body';
    form.innerHTML = content;
    const error = document.createElement('div');
    error.className = 'modal-error';
    form.append(error);
    const footer = document.createElement('div');
    footer.className = 'modal-actions';
    actions.forEach((action) => {
      const button = document.createElement('button');
      button.type = action.submit ? 'submit' : 'button';
      button.className = `button${action.primary ? ' button-blue' : ''}`;
      button.textContent = action.label;
      if (action.danger) button.style.color = '#a64b46';
      if (!action.submit) button.addEventListener('click', async () => {
        try {
          root.replaceChildren();
          await action.action?.();
        } catch (err) { notify(err.message); }
      });
      footer.append(button);
    });
    if (onSubmit) {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        error.textContent = '';
        try { await onSubmit(new FormData(form), root); }
        catch (err) { error.textContent = err.message; }
      });
    }
    form.append(footer);
    box.append(head, form);
    backdrop.append(box);
    backdrop.addEventListener('click', (event) => { if (event.target === backdrop) root.replaceChildren(); });
    root.append(backdrop);
    $('input:not([type=file])', form)?.focus();
    return { form, root };
  }

  function authModal(mode) {
    const register = mode === 'register';
    openModal(register ? 'Create your NexTalk account' : 'Welcome back', `
      <label>Username<input name="username" minlength="3" maxlength="24" autocomplete="username" required></label>
      <label>Password<input name="password" type="password" minlength="8" maxlength="128" autocomplete="${register ? 'new-password' : 'current-password'}" required></label>
      ${register ? '<p class="modal-note">Use 3–24 letters, numbers, or underscores. Passwords must be at least 8 characters.</p>' : ''}
    `, [{ label: register ? 'Create account' : 'Log in', primary: true, submit: true }], async (form, root) => {
      const result = await api(`/api/${register ? 'register' : 'login'}`, { method: 'POST', body: { username: form.get('username'), password: form.get('password') } });
      state.user = result.user;
      root.replaceChildren();
      showClient();
    });
  }

  function openInviteFriend() {
    openModal('Add a friend', '<p class="modal-copy">Enter their NexTalk username. They will receive a request in their Pending tab.</p><label>Username<input name="username" maxlength="24" required placeholder="e.g. riverstone"></label>', [{ label: 'Send request', primary: true, submit: true }], async (form, root) => {
      await api('/api/friends/request', { method: 'POST', body: { username: form.get('username') } });
      root.replaceChildren();
      await refreshFriends();
      notify('Friend request sent.');
    });
  }

  function communityMenu() {
    if (!state.community) {
      openModal('Communities', '<p class="modal-copy">Create a new place for your group, or join one with an invitation code.</p>', [
        { label: 'Create a community', primary: true, action: createCommunity },
        { label: 'Join with a code', action: joinCommunity }
      ]);
      return;
    }
    const community = state.community;
    openModal(community.name, '<p class="modal-copy">Invite people with your community code, update its details, or leave this community.</p>', [
      { label: 'Show invitation code', action: async () => { const data = await api(`/api/communities/${community.id}/invite`); openModal('Invitation code', `<p class="modal-copy">Share this code with friends so they can join:</p><p><strong>${escapeHtml(data.inviteCode)}</strong></p>`, [{ label: 'Copy code', action: async () => { await navigator.clipboard.writeText(data.inviteCode); notify('Invitation code copied.'); } }]); } },
      ...(community.owner_id === state.user.id ? [{ label: 'Edit community', action: () => editCommunity(community) }] : []),
      { label: 'Leave community', danger: true, action: async () => { await api(`/api/communities/${community.id}/leave`, { method: 'POST', body: {} }); state.communities = state.communities.filter((item) => item.id !== community.id); state.community = null; renderCommunities(); showFriends(); notify('You left the community.'); } }
    ]);
  }

  function createCommunity() {
    openModal('Create a community', '<label>Community name<input name="name" maxlength="40" required placeholder="The Campfire Club"></label><p class="modal-note">A #general text channel and Lounge voice channel will be made for you.</p>', [{ label: 'Create community', primary: true, submit: true }], async (form, root) => {
      const result = await api('/api/communities', { method: 'POST', body: { name: form.get('name') } });
      root.replaceChildren();
      state.communities.push(result.community);
      renderCommunities();
      await openCommunity(result.community.id);
    });
  }

  function joinCommunity() {
    openModal('Join a community', '<label>Invitation code<input name="inviteCode" maxlength="20" required placeholder="e.g. a1b2c3d4e5"></label>', [{ label: 'Join community', primary: true, submit: true }], async (form, root) => {
      const result = await api('/api/communities/join', { method: 'POST', body: { inviteCode: form.get('inviteCode') } });
      root.replaceChildren();
      if (!state.communities.some((item) => item.id === result.community.id)) state.communities.push(result.community);
      renderCommunities();
      await openCommunity(result.community.id);
    });
  }

  function editCommunity(community) {
    openModal('Community settings', `<label>Community name<input name="name" value="${escapeHtml(community.name)}" maxlength="40" required></label><label>Community icon<input name="icon" type="file" accept="image/png,image/jpeg,image/gif,image/webp"></label>`, [{ label: 'Save changes', primary: true, submit: true }], async (form, root) => {
      const file = form.get('icon');
      const icon = file?.size ? await readImage(file, 256000) : undefined;
      const result = await api(`/api/communities/${community.id}`, { method: 'PATCH', body: { name: form.get('name'), ...(icon ? { icon } : {}) } });
      root.replaceChildren();
      await openCommunity(result.community.id);
    });
  }

  function addChannel(type = 'text') {
    if (!state.community) return notify('Choose a community first.');
    const roles = '<option value="member">All members</option><option value="admin">Community admins</option><option value="owner">Owner only</option>';
    openModal(`Add ${type} channel`, `<label>Channel name<input name="name" maxlength="40" required placeholder="${type === 'text' ? 'town-square' : 'Lounge'}"></label>${type === 'text' ? '<label>Description<input name="description" maxlength="160" placeholder="What is this channel for?"></label>' : ''}<label>Who can read<select name="readRole">${roles}</select></label><label>Who can send / join<select name="writeRole">${roles}</select></label><p class="modal-note">Only community owners and admins can add channels or change permissions.</p>`, [{ label: 'Create channel', primary: true, submit: true }], async (form, root) => {
      await api(`/api/communities/${state.community.id}/channels`, { method: 'POST', body: { name: form.get('name'), type, description: form.get('description') || '', readRole: form.get('readRole'), writeRole: form.get('writeRole') } });
      root.replaceChildren();
      await openCommunity(state.community.id);
    });
  }

  function editChannelPermissions() {
    const channel = state.channel || state.selectedVoiceChannel;
    if (!channel) return notify('Choose a channel first.');
    openModal(`Permissions · ${channel.type === 'text' ? '#' : '◖'}${channel.name}`, `<label>Who can read<select name="readRole"><option value="member" ${channel.read_role === 'member' ? 'selected' : ''}>All members</option><option value="admin" ${channel.read_role === 'admin' ? 'selected' : ''}>Community admins</option><option value="owner" ${channel.read_role === 'owner' ? 'selected' : ''}>Owner only</option></select></label><label>Who can send${channel.type === 'voice' ? ' / join' : ''}<select name="writeRole"><option value="member" ${channel.write_role === 'member' ? 'selected' : ''}>All members</option><option value="admin" ${channel.write_role === 'admin' ? 'selected' : ''}>Community admins</option><option value="owner" ${channel.write_role === 'owner' ? 'selected' : ''}>Owner only</option></select></label><p class="modal-note">Write access must include everyone who can read the channel.</p>`, [{ label: 'Save permissions', primary: true, submit: true }], async (form, root) => {
      await api(`/api/channels/${channel.id}/permissions`, { method: 'PATCH', body: { readRole: form.get('readRole'), writeRole: form.get('writeRole') } });
      root.replaceChildren();
      await openCommunity(state.community.id);
      const updatedChannel = state.community.channels.find((item) => item.id === channel.id);
      if (updatedChannel && updatedChannel.type === 'text') await openChannel(updatedChannel);
      else if (updatedChannel) state.selectedVoiceChannel = updatedChannel;
      notify('Channel permissions saved.');
    });
  }

  function newMessage() {
    openModal('Start a conversation', `<label>Choose a friend<select name="friend" required>${state.friends.map((friend) => `<option value="${friend.id}">${escapeHtml(friend.username)}</option>`).join('')}</select></label>${state.friends.length ? '' : '<p class="modal-copy">Add a friend before starting a conversation.</p>'}`, [{ label: 'Open conversation', primary: true, submit: true }], async (form, root) => {
      const friend = state.friends.find((item) => item.id === Number(form.get('friend')));
      if (!friend) throw new Error('You do not have any friends yet.');
      root.replaceChildren();
      await openDm(friend);
    });
  }

  function profileModal() {
    openModal('Account settings', `<label>Username<input name="username" value="${escapeHtml(state.user.username)}" maxlength="24" required></label><label>Status<select name="status"><option value="online" ${state.user.status === 'online' ? 'selected' : ''}>Online</option><option value="away" ${state.user.status === 'away' ? 'selected' : ''}>Away</option><option value="busy" ${state.user.status === 'busy' ? 'selected' : ''}>Busy</option><option value="offline" ${state.user.status === 'offline' ? 'selected' : ''}>Appear offline</option></select></label><label>Status message<input name="statusMessage" value="${escapeHtml(state.user.statusMessage || '')}" maxlength="80" placeholder="What are you up to?"></label><label>Profile picture<input name="avatar" type="file" accept="image/png,image/jpeg,image/gif,image/webp"></label><p class="modal-note">Profile image limit: 256 KB. JPG, PNG, GIF or WebP.</p>`, [{ label: 'Save profile', primary: true, submit: true }, { label: 'Sign out', action: logout }], async (form, root) => {
      const file = form.get('avatar');
      const avatar = file?.size ? await readImage(file, 256000) : undefined;
      const result = await api('/api/profile', { method: 'PATCH', body: { username: form.get('username'), status: form.get('status'), statusMessage: form.get('statusMessage'), ...(avatar ? { avatar } : {}) } });
      state.user = result.user;
      root.replaceChildren();
      renderSelf();
      loadInitial();
      notify('Profile saved.');
    });
  }

  function showUserProfile(person) {
    openModal(person.username, `<p class="modal-copy"><strong>${escapeHtml(person.status || 'offline')}</strong>${person.statusMessage ? ` · ${escapeHtml(person.statusMessage)}` : ''}</p>`, [
      ...(state.friends.some((friend) => friend.id === person.id) ? [{ label: 'Message', primary: true, action: () => openDm(person) }] : []),
      ...(['owner', 'admin'].includes(state.members?.find((member) => member.id === state.user.id)?.role) && person.id !== state.user.id && state.members?.some((member) => member.id === person.id && (member.role !== 'owner' && (member.role !== 'admin' || state.members.find((current) => current.id === state.user.id)?.role === 'owner'))) ? [{
        label: 'Remove from community', danger: true, action: async () => {
          await api(`/api/communities/${state.community.id}/members/${person.id}`, { method: 'DELETE' });
          await openCommunity(state.community.id);
          notify(`${person.username} was removed from the community.`);
        }
      }] : []),
      ...(state.community?.owner_id === state.user.id && state.members?.some((member) => member.id === person.id && member.role !== 'owner') ? [{
        label: state.members.find((member) => member.id === person.id)?.role === 'admin' ? 'Remove admin role' : 'Make community admin',
        action: async () => {
          const role = state.members.find((member) => member.id === person.id)?.role === 'admin' ? 'member' : 'admin';
          await api(`/api/communities/${state.community.id}/members/${person.id}`, { method: 'PATCH', body: { role } });
          await openCommunity(state.community.id);
        }
      }] : []),
      { label: 'Close' }
    ]);
  }

  function readImage(file, maxBytes) {
    return new Promise((resolve, reject) => {
      if (file.size > maxBytes) return reject(new Error(`Image must be smaller than ${Math.round(maxBytes / 1000)} KB.`));
      if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return reject(new Error('Choose a PNG, JPG, GIF or WebP image.'));
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Could not read the selected image.'));
      reader.readAsDataURL(file);
    });
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function toggleTab(tab) {
    state.tab = tab;
    $$('.tab[data-tab]').forEach((button) => button.classList.toggle('active', button.dataset.tab === tab));
    renderFriends();
  }

  async function logout() {
    if (state.voice) leaveVoice();
    try { await api('/api/logout', { method: 'POST', body: {} }); }
    catch (error) { notify(error.message); return; }
    state.socket?.disconnect();
    state.socket = null;
    state.user = null;
    state.communities = [];
    state.friends = [];
    showLanding();
  }

  async function submitMessage(event) {
    event.preventDefault();
    const input = $('#message-input');
    const content = input.value.trim();
    if (!content && !state.pendingImage) return;
    try {
      const body = state.channel ? { channelId: state.channel.id, content, image: state.pendingImage } : { userId: state.dm.id, content, image: state.pendingImage };
      await api('/api/messages', { method: 'POST', body });
      input.value = '';
      state.pendingImage = null;
      $('#image-input').value = '';
    } catch (error) { notify(error.message); }
  }

  function startTyping() {
    if (!state.socket) return;
    if (state.channel) state.socket.emit('typing', { channelId: state.channel.id });
    else if (state.dm) state.socket.emit('typing', { userId: state.dm.id });
  }

  async function toggleVoice(channel) {
    if (state.voice?.id === channel.id) return leaveVoice();
    if (state.voice) leaveVoice();
    if (!navigator.mediaDevices?.getUserMedia) return notify('Voice chat needs a secure connection (HTTPS or localhost).');
    try {
      state.selectedVoiceChannel = channel;
      state.voice = { id: channel.id, name: channel.name };
      state.voiceUsers = new Map([[state.socket.id, state.user.username]]);
      state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.socket.emit('voice-join', { channelId: channel.id });
      $('#chat-title').textContent = `◖ ${channel.name}`;
      $('#chat-title-icon').textContent = '◖';
      $('#chat-subtitle').textContent = 'Connected to voice · Click the channel again to leave';
      $('#friends-view').classList.add('hidden');
      $('#message-view').classList.add('hidden');
      $('#welcome-view').classList.remove('hidden');
      $('.welcome-emblem').textContent = '◖';
      $('.welcome-view h2').textContent = `You're in ${channel.name}`;
      $('.welcome-view p').textContent = 'Your microphone is connected. Use the controls at bottom left to mute or deafen.';
      $('#voice-participants').classList.add('visible');
      renderVoiceParticipants();
      $('#members-panel').classList.remove('hidden');
      renderCommunityChannels({ community: state.community, channels: state.community.channels || [], members: state.community.members || [] });
      notify(`Joined ${channel.name}.`);
    } catch (error) {
      state.voice = null;
      notify(error.name === 'NotAllowedError' ? 'Allow microphone access to join voice.' : `Could not start voice: ${error.message}`);
    }
  }

  function leaveVoice() {
    state.voice = null;
    state.socket?.emit('voice-leave');
    state.localStream?.getTracks().forEach((track) => track.stop());
    state.localStream = null;
    state.peers.forEach((peer) => peer.connection.close());
    state.peers.clear();
    state.voiceUsers?.clear();
    $('#voice-participants')?.classList.remove('visible');
    state.muted = false;
    state.deafened = false;
    $('[data-action="mic"]')?.classList.remove('toggled');
    $('[data-action="deafen"]')?.classList.remove('toggled');
    $$('audio.remote-audio').forEach((audio) => audio.remove());
    showWelcome();
  }

  function renderVoiceParticipants() {
    const root = $('#voice-participants');
    if (!root || !state.voiceUsers) return;
    root.replaceChildren();
    const heading = document.createElement('strong');
    heading.textContent = `IN VOICE — ${state.voiceUsers.size}`;
    root.append(heading);
    state.voiceUsers.forEach((name) => {
      const label = document.createElement('span');
      label.textContent = `◖ ${name}`;
      root.append(label);
    });
  }

  async function createPeer(socketId, offerer) {
    if (!state.localStream || state.peers.has(socketId)) return;
    const connection = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    const peer = { connection, pendingCandidates: [] };
    state.peers.set(socketId, peer);
    state.localStream.getTracks().forEach((track) => connection.addTrack(track, state.localStream));
    connection.onicecandidate = (event) => {
      if (event.candidate) state.socket.emit('voice-signal', { to: socketId, signal: { candidate: event.candidate }, channelId: state.voice?.id });
    };
    connection.ontrack = (event) => {
      let audio = $(`audio[data-peer="${socketId}"]`);
      if (!audio) {
        audio = document.createElement('audio');
        audio.className = 'remote-audio';
        audio.dataset.peer = socketId;
        audio.autoplay = true;
        document.body.append(audio);
      }
      audio.srcObject = event.streams[0];
      audio.muted = state.deafened;
    };
    connection.onconnectionstatechange = () => {
      if (['failed', 'closed', 'disconnected'].includes(connection.connectionState)) closePeer(socketId);
    };
    if (offerer) {
      const offer = await connection.createOffer();
      await connection.setLocalDescription(offer);
      state.socket.emit('voice-signal', { to: socketId, signal: { description: connection.localDescription }, channelId: state.voice?.id });
    }
  }

  async function receiveSignal(socketId, signal) {
    try {
      if (!state.peers.has(socketId)) await createPeer(socketId, false);
      const peer = state.peers.get(socketId);
      if (!peer) return;
      if (signal.description) {
        await peer.connection.setRemoteDescription(signal.description);
        for (const candidate of peer.pendingCandidates) await peer.connection.addIceCandidate(candidate);
        peer.pendingCandidates = [];
        if (signal.description.type === 'offer') {
          const answer = await peer.connection.createAnswer();
          await peer.connection.setLocalDescription(answer);
          state.socket.emit('voice-signal', { to: socketId, signal: { description: peer.connection.localDescription }, channelId: state.voice?.id });
        }
      } else if (signal.candidate) {
        if (peer.connection.remoteDescription) await peer.connection.addIceCandidate(signal.candidate);
        else peer.pendingCandidates.push(signal.candidate);
      }
    } catch (error) { console.error('Voice signaling failed:', error); }
  }

  function closePeer(socketId) {
    const peer = state.peers.get(socketId);
    peer?.connection.close();
    state.peers.delete(socketId);
    $(`audio[data-peer="${socketId}"]`)?.remove();
  }

  function toggleMic() {
    if (!state.localStream) return notify('Join a voice channel to use your microphone.');
    state.muted = !state.muted;
    state.localStream.getAudioTracks().forEach((track) => { track.enabled = !state.muted && !state.deafened; });
    $('[data-action="mic"]').classList.toggle('toggled', state.muted);
    $('[data-action="mic"]').title = state.muted ? 'Unmute microphone' : 'Mute microphone';
    notify(state.muted ? 'Microphone muted.' : 'Microphone on.');
  }

  function toggleDeafen() {
    if (!state.voice) return notify('Join a voice channel to deafen.');
    state.deafened = !state.deafened;
    $$('audio.remote-audio').forEach((audio) => { audio.muted = state.deafened; });
    if (state.localStream) state.localStream.getAudioTracks().forEach((track) => { track.enabled = !state.deafened && !state.muted; });
    $('[data-action="deafen"]').classList.toggle('toggled', state.deafened);
    notify(state.deafened ? 'Deafened.' : 'Audio restored.');
  }

  document.addEventListener('click', async (event) => {
    const tab = event.target.closest('[data-tab]');
    if (tab) return toggleTab(tab.dataset.tab);
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    try {
      if (action === 'login' || action === 'register') authModal(action);
      else if (action === 'show-friends') showFriends();
      else if (action === 'invite-friend') openInviteFriend();
      else if (action === 'community-menu') communityMenu();
      else if (action === 'add-channel') addChannel(button.dataset.type || 'text');
      else if (action === 'profile') profileModal();
      else if (action === 'new-message') newMessage();
      else if (action === 'logout') await logout();
      else if (action === 'mic') toggleMic();
      else if (action === 'deafen') toggleDeafen();
      else if (action === 'attach-image') $('#image-input').click();
      else if (action === 'show-members') $('#members-panel').classList.toggle('hidden');
      else if (action === 'channel-permissions') editChannelPermissions();
    } catch (error) { notify(error.message); }
  });

  $('#message-form').addEventListener('submit', submitMessage);
  $('#message-input').addEventListener('input', startTyping);
  $('#image-input').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      state.pendingImage = await readImage(file, 1000000);
      $('#message-input').placeholder = 'Image ready — add a caption or send';
      notify(`${file.name} attached.`);
    } catch (error) { notify(error.message); event.target.value = ''; }
  });
  $$('.tab[data-tab]').forEach((button) => button.addEventListener('click', () => toggleTab(button.dataset.tab)));

  api('/api/me').then(({ user }) => {
    if (user) { state.user = user; showClient(); }
    else showLanding();
  }).catch(() => showLanding());
})();
