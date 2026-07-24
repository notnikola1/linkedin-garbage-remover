# Linkedin Garbage Remover



## Getting started

### 1

git clone https://gitlab.com/ndagovic/linkedin-garbage-remover.git

OR

Download the zip file (Image & tutorial -> https://royalsoftworks.com/linkedinremover.png), unzip somewhere

### Note - dist is included on purpose so that the extension is "plug n play" as much as possible, dont @ me

### 2 (optional)

The popup UI is an Angular app (built with [Zard UI](https://zardui.com))

```
cd popup-app
npm install
npm run build
```

This produces `popup-app/dist/popup-app/browser/`, which `manifest.json` points at. Re-run `npm run build` (or `npm run watch` for an auto-rebuilding dev loop) after changing anything under `popup-app/src`, then reload the extension in Chrome.

### 3

In Chrome -> [ Three dots ] -> Extensions -> Enable dev mode (upper right corner) -> Load Unpacked -> Point it to the folder where you downloaded (or unzipped) this (the repo root, not the `popup-app` folder).

Go to LinkedIn (or refresh the page) - open the extension -> start adding words to block garbage, or keywords to highlight instead of hiding. Add enough words, export the wordlist into a .txt and share with a friend. 
