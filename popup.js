// Splits raw text on any whitespace (spaces, newlines, tabs), dedupes
// case-insensitively against the existing list, and adds what's new.
function splitTokens(rawText) {
  return String(rawText).split(/\s+/).filter(Boolean);
}

// Wires up one word-list section (add/remove/clear/import/export) against a
// given chrome.storage.sync key. Used for the feed word list and each of the
// three job-search filter lists.
function createWordList({ storageKey, input, addBtn, clearBtn, listEl, emptyMsg, importBtn, exportBtn, importFile, exportFileName }) {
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
    chrome.storage.sync.set({ [storageKey]: words });
  }

  function addMany(rawText) {
    const tokens = splitTokens(rawText);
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

  function clearAll() {
    if (!words.length) return;
    const count = words.length;
    if (!window.confirm(`Remove all ${count} word${count === 1 ? "" : "s"} from this list?`)) return;
    words = [];
    save();
    render();
  }

  addBtn.addEventListener("click", addFromInput);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addFromInput();
  });
  clearBtn.addEventListener("click", clearAll);

  if (importBtn && importFile) {
    importBtn.addEventListener("click", () => importFile.click());
    importFile.addEventListener("change", () => {
      const file = importFile.files[0];
      if (file) {
        const reader = new FileReader();
        reader.onload = () => addMany(reader.result);
        reader.readAsText(file);
      }
      importFile.value = ""; // allow re-importing the same file
    });
  }

  if (exportBtn) {
    exportBtn.addEventListener("click", () => {
      const blob = new Blob([words.join("\n") + (words.length ? "\n" : "")], {
        type: "text/plain",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = exportFileName || "blocked-words.txt";
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  chrome.storage.sync.get({ [storageKey]: [] }, (data) => {
    words = Array.isArray(data[storageKey]) ? data[storageKey] : [];
    render();
  });
}

createWordList({
  storageKey: "blockedWords",
  input: document.getElementById("word-input"),
  addBtn: document.getElementById("add-btn"),
  clearBtn: document.getElementById("clear-btn"),
  listEl: document.getElementById("word-list"),
  emptyMsg: document.getElementById("empty-msg"),
  importBtn: document.getElementById("import-btn"),
  exportBtn: document.getElementById("export-btn"),
  importFile: document.getElementById("import-file"),
  exportFileName: "blocked-words.txt",
});

createWordList({
  storageKey: "blockedCompanies",
  input: document.getElementById("company-input"),
  addBtn: document.getElementById("company-add-btn"),
  clearBtn: document.getElementById("company-clear-btn"),
  listEl: document.getElementById("company-list"),
  emptyMsg: document.getElementById("company-empty-msg"),
});

createWordList({
  storageKey: "blockedPositions",
  input: document.getElementById("position-input"),
  addBtn: document.getElementById("position-add-btn"),
  clearBtn: document.getElementById("position-clear-btn"),
  listEl: document.getElementById("position-list"),
  emptyMsg: document.getElementById("position-empty-msg"),
});

createWordList({
  storageKey: "blockedJobDescriptions",
  input: document.getElementById("description-input"),
  addBtn: document.getElementById("description-add-btn"),
  clearBtn: document.getElementById("description-clear-btn"),
  listEl: document.getElementById("description-list"),
  emptyMsg: document.getElementById("description-empty-msg"),
});

// Tabs
const tabButtons = document.querySelectorAll(".tab-btn");
const tabPanels = document.querySelectorAll(".tab-panel");
tabButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    tabButtons.forEach((b) => b.classList.toggle("active", b === btn));
    tabPanels.forEach((panel) => {
      panel.hidden = panel.dataset.tabPanel !== btn.dataset.tab;
    });
  });
});

let websiteButton = document.getElementById('websiteLink');
websiteButton.addEventListener('click', function(){
    window.open('https://royalsoftworks.com')
})
