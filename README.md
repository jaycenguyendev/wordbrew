# Wordbrew

Flashcard site for learning English vocabulary. Paste a word list and it brews a deck with IPA, Vietnamese meaning and example sentences, then study with paper-twist flip cards or a quiz.

- Plain list: one word per line, or `word - meaning` to set your own meaning.
- Numbered blocks: `number → word → /IPA/ → meaning → example → translation`; your text is kept as written.
- Quiz: meaning → word, word → meaning, fill the gap, listen and type.

Static HTML/CSS/JS, no build step. Data stays in the browser's localStorage.

Sources: [dictionaryapi.dev](https://dictionaryapi.dev), [Tatoeba](https://tatoeba.org), [MyMemory](https://mymemory.translated.net).

Run locally: `python3 -m http.server 4320` in this folder.
