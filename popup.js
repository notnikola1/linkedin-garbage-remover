const input = document.getElementById("word-input");
const addBtn = document.getElementById("add-btn");
const importBtn = document.getElementById("import-btn");
const exportBtn = document.getElementById("export-btn");
const importFile = document.getElementById("import-file");
const listEl = document.getElementById("word-list");
const emptyMsg = document.getElementById("empty-msg");

let words = [];

function render() {
  listEl.replaceChildren();
  emptyMsg.style.display = words.length ? "none" : "block";

  for (const word of words) {
    const li = document.createElement("li");

    const span = document.createElement("span");
    span.textContent = word;

    const removeBtn = document.createElement("button");
    removeBtn.textContent = "✕";
    removeBtn.title = `Remove "${word}"`;
    removeBtn.addEventListener("click", () => removeWord(word));

    li.append(span, removeBtn);
    listEl.appendChild(li);
  }
}

function save() {
  chrome.storage.sync.set({ blockedWords: words });
}

// Splits raw text on any whitespace (spaces, newlines, tabs), dedupes
// case-insensitively against the existing list, and adds what's new.
function addMany(rawText) {
  const tokens = String(rawText).split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;

  const existing = new Set(words.map((w) => w.toLowerCase()));
  let added = 0;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (existing.has(lower)) continue;
    existing.add(lower);
    words.push(token);
    added++;
  }
  if (added) {
    words.sort((a, b) => a.localeCompare(b));
    save();
    render();
  }
  return added;
}

function addFromInput() {
  addMany(input.value);
  input.value = "";
  input.focus();
}

function removeWord(word) {
  words = words.filter((w) => w !== word);
  save();
  render();
}

function exportTxt() {
  const blob = new Blob([words.join("\n") + (words.length ? "\n" : "")], {
    type: "text/plain",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "blocked-words.txt";
  a.click();
  URL.revokeObjectURL(url);
}

function importTxt(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => addMany(reader.result);
  reader.readAsText(file);
}

addBtn.addEventListener("click", addFromInput);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addFromInput();
});

let websiteButton = document.getElementById('websiteLink');
websiteButton.addEventListener('click', function(){
    window.open('https://royalsoftworks.com')
})

importBtn.addEventListener("click", () => importFile.click());
importFile.addEventListener("change", () => {
  importTxt(importFile.files[0]);
  importFile.value = ""; // allow re-importing the same file
});
exportBtn.addEventListener("click", exportTxt);

chrome.storage.sync.get({ blockedWords: [] }, (data) => {
  words = Array.isArray(data.blockedWords) ? data.blockedWords : [];
  render();
});
