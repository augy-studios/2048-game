// The live chat panel: a button with an unread badge, and a panel with the
// messages, the players (mute, and remove for the host), a text box and quick
// reactions. No network here: js/race.js passes in what to do with a message
// and feeds it what arrives. Everything is drawn with textContent, never
// innerHTML. Messages live in memory only and go when the session ends.

import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, setChatEnabled } from "./chat-core.js";
import { icon } from "./icons.js";

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

export function initChat({ send, kick }) {
  let active = false; // in a multiplayer session
  let open = false;
  let unread = 0;
  let players = []; // [{ sid, name, self, canKick }]
  const muted = new Set(); // sids, this device and session only
  let stuck = true; // autoscroll until the player scrolls up

  const button = el("button", "chat-btn");
  button.type = "button";
  button.hidden = true;
  button.setAttribute("aria-label", "Open chat");
  button.setAttribute("aria-expanded", "false");
  const bubble = el("span", "chat-btn-icon");
  bubble.innerHTML = icon("chat"); // our own constant SVG, never message text
  const badge = el("span", "chat-badge");
  badge.hidden = true;
  button.append(bubble, badge);

  const panel = el("section", "chat-panel glass");
  panel.hidden = true;
  panel.setAttribute("aria-label", "Chat");
  const head = el("div", "chat-head");
  const title = el("h2", "chat-title", "Chat");
  const offLink = el("button", "chat-link", "Turn chat off");
  offLink.type = "button";
  const closeBtn = el("button", "icon-btn small");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close chat");
  closeBtn.innerHTML = icon("close");
  head.append(title, offLink, closeBtn);

  const peopleBox = el("ul", "chat-people");
  peopleBox.setAttribute("aria-label", "Players");
  const log = el("div", "chat-log");
  log.setAttribute("role", "log");
  log.setAttribute("aria-live", "polite");
  log.tabIndex = 0;

  const quick = el("div", "chat-quick");
  for (const text of QUICK_CHAT) {
    const chip = el("button", "chat-chip", text);
    chip.type = "button";
    chip.addEventListener("click", () => submit(text));
    quick.append(chip);
  }

  const form = el("form", "chat-form");
  form.autocomplete = "off";
  const input = el("input", "field chat-input");
  input.type = "text";
  input.maxLength = CHAT_MAX;
  input.placeholder = "Say something";
  input.setAttribute("aria-label", "Chat message");
  input.enterKeyHint = "send";
  const count = el("span", "chat-count");
  count.hidden = true;
  const sendBtn = el("button", "btn btn-primary chat-send", "Send");
  sendBtn.type = "submit";
  form.append(input, count, sendBtn);

  panel.append(head, peopleBox, log, quick, form);
  document.body.append(button, panel);

  /* ---- state ---- */

  function visible() {
    return active && chatEnabled();
  }

  function refresh() {
    button.hidden = !visible();
    if (!visible()) {
      open = false;
      panel.hidden = true;
    }
    panel.hidden = !(open && visible());
    button.setAttribute("aria-expanded", String(!panel.hidden));
    badge.hidden = unread === 0 || open;
    badge.textContent = unread > 99 ? "99+" : String(unread);
    button.setAttribute("aria-label", unread && !open ? `Open chat, ${unread} unread` : "Open chat");
    syncToggles();
  }

  function setOpen(on) {
    open = on && visible();
    if (open) {
      unread = 0;
      stuck = true;
      refresh();
      scrollDown();
      input.focus({ preventScroll: true });
    } else refresh();
  }

  const scrollDown = () => {
    log.scrollTop = log.scrollHeight;
  };

  function line(className, ...parts) {
    const row = el("p", `chat-line ${className}`);
    row.append(...parts);
    log.append(row);
    while (log.children.length > CHAT_KEEP) log.firstChild.remove();
    if (stuck) scrollDown();
    return row;
  }

  function renderPeople() {
    peopleBox.replaceChildren(
      ...players
        .filter((p) => !p.self)
        .map((p) => {
          const li = el("li", "chat-person");
          li.append(el("span", "chat-person-name", p.name));
          const mute = el("button", "chat-link", muted.has(p.sid) ? "Unmute" : "Mute");
          mute.type = "button";
          mute.setAttribute("aria-label", `${muted.has(p.sid) ? "Unmute" : "Mute"} ${p.name}`);
          mute.addEventListener("click", () => {
            if (muted.has(p.sid)) muted.delete(p.sid);
            else muted.add(p.sid);
            renderPeople();
          });
          li.append(mute);
          if (p.canKick) {
            const remove = el("button", "chat-link danger", "Remove");
            remove.type = "button";
            remove.setAttribute("aria-label", `Remove ${p.name} from the game`);
            remove.addEventListener("click", () => kick(p.sid, p.name));
            li.append(remove);
          }
          return li;
        })
    );
    peopleBox.hidden = peopleBox.children.length === 0;
  }

  function submit(raw) {
    if (!chatEnabled()) return;
    // Cleaned here too, for the feel of it; the host cleans again.
    const text = cleanChat(raw);
    if (text === null) return;
    send(text);
    if (raw === input.value) {
      input.value = "";
      updateCount();
    }
    stuck = true;
  }

  function updateCount() {
    const left = CHAT_MAX - [...input.value].length;
    count.hidden = left > 30;
    count.textContent = String(left);
  }

  /* ---- events ---- */

  button.addEventListener("click", () => setOpen(!open));
  closeBtn.addEventListener("click", () => {
    setOpen(false);
    button.focus();
  });
  offLink.addEventListener("click", () => {
    setChatEnabled(false);
    refresh();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submit(input.value);
  });
  input.addEventListener("input", updateCount);
  // Keys typed here are not the game's.
  panel.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      setOpen(false);
      button.focus();
    }
  });
  log.addEventListener("scroll", () => {
    stuck = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  });

  // The Settings switch and any other place that flips the device setting.
  const toggles = [...document.querySelectorAll("[data-chat-toggle]")];
  function syncToggles() {
    const on = chatEnabled();
    for (const t of toggles) {
      t.setAttribute("aria-checked", String(on));
      const state = t.querySelector(".switch-state");
      if (state) state.textContent = on ? "On" : "Off";
    }
  }
  for (const t of toggles) {
    t.addEventListener("click", () => {
      setChatEnabled(!chatEnabled());
      refresh();
    });
  }
  window.addEventListener("storage", refresh);
  syncToggles();

  return {
    // In (or out of) a multiplayer session. Leaving clears everything.
    setActive(on) {
      if (!on) {
        this.clear();
      }
      active = on;
      refresh();
    },
    setPlayers(list) {
      players = list;
      renderPeople();
    },
    // A message from the host's relay: { from, name, text, own }.
    receive({ from, name, text, own }) {
      if (!visible()) return;
      if (!own && muted.has(from)) return;
      line(own ? "own" : "", el("strong", "chat-name", `${name}: `), document.createTextNode(text));
      if (!open && !own) {
        unread += 1;
        refresh();
      }
    },
    system(text) {
      if (!visible()) return;
      line("system", document.createTextNode(text));
    },
    clear() {
      log.replaceChildren();
      muted.clear();
      players = [];
      unread = 0;
      open = false;
      input.value = "";
      updateCount();
      renderPeople();
      refresh();
    },
  };
}
