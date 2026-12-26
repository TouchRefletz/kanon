# Kanon Editor Support (`kanon lsp`)

Kanon v0.8.0 includes a zero-dependency Language Server speaking JSON-RPC 2.0 over stdio:

```bash
node dist/cli.js lsp
```

Features:
- **Live diagnostics** (errors & warnings scoped to the open file, including `import` / `continues` resolution)
- **Contextual autocomplete** (keywords, epistemic states, symbols, and dot-completion for `world.`, `<Character>.`, `<Item>.`, `<Fact>.`)
- **Go to definition** (jumps directly into `bible/*.kn` declarations)
- **Live compiled-state hover** (shows character location, items, knowledge, item owner, fact truth, and `world.*` values *at the scene under your cursor*)

## VS Code

```bash
cd editors/vscode
npm install
# Press F5 in VS Code (Run Extension Development Host), or package with `npx @vscode/vsce package`
```

Optionally set `"kanon.serverPath": "/path/to/kanon/dist/cli.js"` in VS Code settings if your story workspace is separate from the Kanon repo.

## Neovim (`nvim-lspconfig` / built-in `vim.lsp.start`)

```lua
vim.api.nvim_create_autocmd("FileType", {
  pattern = "kanon",
  callback = function()
    vim.lsp.start({
      name = "kanon",
      cmd = { "node", "/path/to/kanon/dist/cli.js", "lsp" },
      root_dir = vim.fn.getcwd(),
    })
  end,
})
```
