const link = location.hash.slice(1);
const form = document.querySelector("#unlock");
const password = document.querySelector("#password");
const submit = form.querySelector("button");
const status = document.querySelector("#reader-status");
const pages = document.querySelector("#pages");
const image = document.querySelector("#guide-page");
const count = document.querySelector("#page-number");
const previous = document.querySelector("#previous");
const next = document.querySelector("#next");
const transcript = document.querySelector("#transcript");
const pageText = document.querySelector("#page-text");
const links = document.querySelector("#page-links");
const linkList = links.querySelector("ul");

let page = 1;
let session = null;
let imageUrl;
let request;
let timer;

function clearPage() {
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = undefined;
  image.removeAttribute("src");
  image.hidden = true;
  links.hidden = true;
  links.open = false;
  linkList.replaceChildren();
  pageText.textContent = "";
}

function checkExpiration() {
  if (!session) return true;
  const remaining = session.deadline - Date.now();
  clearTimeout(timer);
  if (remaining > 0) {
    timer = setTimeout(checkExpiration, Math.min(remaining, 60_000));
    return false;
  }
  session = null;
  request?.abort();
  clearPage();
  pages.hidden = true;
  status.textContent = "Your 30-day access has ended.";
  return true;
}

async function readPage(path, signal) {
  const response = await fetch(`/api/reader/pages/${page}${path}`, {
    headers: { Authorization: "Bearer " + session.token },
    signal,
  });
  if (response.status === 410 && session && !signal.aborted) {
    session.deadline = 0;
    checkExpiration();
  }
  if (!response.ok) throw new Error("Page unavailable");
  return response;
}

async function loadDetails(signal) {
  try {
    const details = await (await readPage("/details", signal)).json();
    if (signal.aborted || checkExpiration()) return;
    pageText.textContent = details.text || "No text is available for this page.";
    for (const item of details.links) {
      const url = new URL(item.url);
      if (url.protocol !== "https:") continue;
      const entry = document.createElement("li");
      const anchor = document.createElement("a");
      anchor.href = url.href;
      anchor.textContent = item.label;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      entry.append(anchor);
      linkList.append(entry);
    }
    links.hidden = !linkList.childElementCount;
  } catch {
    if (!signal.aborted) pageText.textContent = "Page text and links are temporarily unavailable.";
  }
}

async function showPage(number) {
  if (checkExpiration()) return;
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  page = number;
  transcript.open = false;
  clearPage();
  count.textContent = `Page ${page} of ${session.pages}`;
  previous.disabled = page === 1;
  next.disabled = page === session.pages;
  status.textContent = "Loading page…";
  void loadDetails(signal);
  try {
    const file = await (await readPage("", signal)).blob();
    if (signal.aborted || checkExpiration()) return;
    imageUrl = URL.createObjectURL(file);
    image.src = imageUrl;
    image.alt = `Page ${page} of Cut the Cord`;
    image.hidden = false;
    status.textContent = "";
  } catch {
    if (!signal.aborted) status.textContent = "Couldn’t load this page. Use the page buttons to try again.";
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  submit.disabled = true;
  status.textContent = "Opening your guide…";
  try {
    const response = await fetch("/api/reader/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ link, password: password.value }),
    });
    const data = await response.json();
    if (!response.ok) {
      status.textContent = data.error || "Couldn’t open the guide.";
      if (response.status === 410 || response.status === 404) form.hidden = true;
      return;
    }
    session = { ...data, deadline: Date.now() + (data.expires - data.serverTime) * 1000 };
    password.value = "";
    form.hidden = true;
    pages.hidden = false;
    await showPage(1);
  } catch {
    status.textContent = "Couldn’t open the guide. Try again.";
  } finally {
    submit.disabled = false;
  }
});

previous.addEventListener("click", () => showPage(page - 1));
next.addEventListener("click", () => showPage(page + 1));
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkExpiration(); });
window.addEventListener("pageshow", checkExpiration);

if (link) form.hidden = false;
else status.textContent = "Open the reader link from your purchase email.";
