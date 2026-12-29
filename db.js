// DATABASE: login and all communication with Supabase.
let session = JSON.parse(localStorage.getItem("session") || "null");

// ---------- Talking to the database ----------
async function send(path, body, token, method) {
  const headers = { apikey: KEY, "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  // a weak network must not leave the screen waiting for ever
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 20000);
  let response, text, data = null;
  try {
    response = await fetch(URL_BASE + path, { method: method || (body ? "POST" : "GET"), headers, body: body && JSON.stringify(body), signal: stop.signal });
    text = await response.text();
  } catch {
    throw new Error("No connection. Check your records before trying again.");
  } finally {
    clearTimeout(timer);
  }
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    if (response.ok) throw new Error("Something went wrong. Please try again.");
  }
  if (!response.ok) {
    const error = new Error(data?.msg || data?.message || data?.error_description || "Something went wrong.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function keep(data) {
  session = data && { access: data.access_token, refresh: data.refresh_token, expires: Date.now() + data.expires_in * 1000 };
  if (session) localStorage.setItem("session", JSON.stringify(session));
  else localStorage.removeItem("session");
}

// Many requests can find the login expiring at the same moment. Only one of them renews it.
let renewing = null;
function renew() {
  renewing = renewing || (async () => {
    const saved = JSON.parse(localStorage.getItem("session") || "null");
    if (saved && Date.now() <= saved.expires - 60000) return void (session = saved); // renewed in another tab
    try {
      keep(await send("/auth/v1/token?grant_type=refresh_token", { refresh_token: (saved || session).refresh }));
    } catch (error) {
      if (error.status === 400 || error.status === 401) {
        error.status = 401; // a login problem, not a problem with what was being saved
        signOut();
      }
      throw error;
    }
  })().finally(() => renewing = null);
  return renewing;
}

async function api(path, body) {
  if (!session) throw new Error("Please log in.");
  if (Date.now() > session.expires - 60000) await renew();
  return send("/rest/v1/" + path, body, session.access);
}

// The database returns at most 1000 rows at a time, so read in pages
async function readAll(table, order) {
  const rows = [];
  for (;;) {
    const page = await api(`${table}?select=*&order=${order}&limit=1000&offset=${rows.length}`);
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

function signOut() {
  keep(null);
  location.reload();
}
