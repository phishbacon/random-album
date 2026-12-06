const el = (id) => document.getElementById(id);
let pollTimer = null;

async function api(path, options) {
  const res = await fetch(path, options);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    // A challenge page (expired Cloudflare Access session, proxy error) comes
    // back as HTTP 200 HTML, so res.ok alone would report success for a page
    // that is not this app. Say what actually happened instead of failing later.
    const error = new Error(
      'This app did not answer — your Cloudflare Access session may have expired. Reload the page.',
    );
    error.status = res.status;
    error.notApp = true;
    throw error;
  }
  if (!res.ok) {
    const error = new Error(body.message || 'Something went wrong');
    error.status = res.status;
    throw error;
  }
  return body;
}

function show(view) {
  el('sign-in').hidden = view !== 'sign-in';
  el('library').hidden = view !== 'library';
}

function notice(message) {
  el('notice').hidden = !message;
  el('notice').textContent = message || '';
}

function showAccount(user) {
  el('account').hidden = !user;
  el('account-name').textContent = user || '';
}

function setSignInEnabled(enabled) {
  el('sign-in-button').disabled = !enabled;
}

async function loadStatus() {
  try {
    const status = await api('/api/auth/status');
    showAccount(status.user);
    if (status.authed) {
      show('library');
      await loadAlbum();
    } else {
      show('sign-in');
    }
  } catch (error) {
    notice(error.message);
    show('sign-in');
  }
}

async function signIn() {
  setSignInEnabled(false);
  // Open the popup synchronously so popup blockers allow it; fill it in below.
  const popup = window.open('about:blank', 'plex-sign-in', 'popup,width=540,height=760');
  el('sign-in-status').textContent = 'Waiting for Plex sign-in…';
  try {
    const { authUrl } = await api('/api/auth/start', { method: 'POST' });
    if (popup) {
      popup.location.replace(authUrl);
      pollTimer = setInterval(pollSignIn, 1000);
    } else {
      window.location.href = authUrl; // Popup blocked: sign in in this tab.
    }
  } catch (error) {
    el('sign-in-status').textContent = '';
    setSignInEnabled(true);
    notice(error.message);
  }
}

async function pollSignIn() {
  try {
    const status = await api('/api/auth/status');
    if (status.authed) {
      clearInterval(pollTimer);
      el('sign-in-status').textContent = '';
      showAccount(status.user);
      show('library');
      await loadAlbum();
    } else if (status.pin === 'expired') {
      clearInterval(pollTimer);
      el('sign-in-status').textContent = 'Sign-in code expired. Try again.';
      setSignInEnabled(true);
    }
  } catch (error) {
    clearInterval(pollTimer);
    el('sign-in-status').textContent = '';
    setSignInEnabled(true);
    notice(error.message);
  }
}

async function signOut() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // Signing out locally still leaves a usable view of the sign-in screen.
  }
  showAccount(null);
  show('sign-in');
}

function renderLibraryPicker(libraries, selected) {
  const select = el('library-select');
  const signature = libraries.map((l) => `${l.key}:${l.title}`).join('|');
  if (select.dataset.signature !== signature) {
    const all = document.createElement('option');
    all.value = '';
    all.textContent = 'All music libraries';
    select.replaceChildren(all);
    for (const library of libraries) {
      const option = document.createElement('option');
      option.value = library.key;
      option.textContent = library.title;
      select.append(option);
    }
    select.dataset.signature = signature;
  }
  select.value = selected ?? '';
}

async function chooseLibrary(event) {
  const key = event.target.value || null;
  event.target.disabled = true;
  try {
    await api('/api/library', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    await loadAlbum();
  } catch (error) {
    el('album-status').textContent = error.message;
  } finally {
    event.target.disabled = false;
  }
}

function render({ album, server, library, libraries, selected, links }) {
  el('title').textContent = album.title;
  el('artist').textContent = album.artist;
  el('year').textContent = [album.year, library, server].filter(Boolean).join(' · ');

  renderLibraryPicker(libraries, selected);

  const art = el('art');
  art.hidden = !album.art;
  if (album.art) {
    art.src = album.art;
    art.alt = `Cover of ${album.title} by ${album.artist}`;
  } else {
    art.removeAttribute('src');
    art.alt = '';
  }

  for (const [id, link] of [
    ['apple', links.apple],
    ['spotify', links.spotify],
  ]) {
    const anchor = el(id);
    anchor.hidden = !link;
    if (link) anchor.href = link.url;
    else anchor.removeAttribute('href');
  }

  const suffixes = [];
  if (!links.apple) suffixes.push('not on Apple Music');
  if (!links.spotify) suffixes.push('not on Spotify');
  el('album-status').textContent = suffixes.length
    ? `Found in ${library} — ${suffixes.join(', ')}`
    : `Found in ${library}`;
}

async function loadAlbum() {
  const button = el('again');
  button.disabled = true;
  el('album-status').textContent = 'Finding a random album…';
  try {
    const data = await api('/api/album');
    render(data);
  } catch (error) {
    if (error.status === 401) {
      show('sign-in');
      el('sign-in-status').textContent = error.message;
    } else {
      el('album-status').textContent = error.message;
    }
  } finally {
    button.disabled = false;
  }
}

el('sign-in-button').addEventListener('click', signIn);
el('sign-out').addEventListener('click', signOut);
el('again').addEventListener('click', loadAlbum);
el('library-select').addEventListener('change', chooseLibrary);

loadStatus();
