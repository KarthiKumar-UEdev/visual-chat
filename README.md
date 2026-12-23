# Visual Chat

A visual chat window for Claude Code that runs on your own computer: saved sessions, projects, a file viewer,
approve and reject buttons, model choice, live plan usage, a command panel and undo.

This is an unofficial project. It is not made or endorsed by Anthropic.

## Install as a Claude Code plugin

You need [Claude Code](https://code.claude.com) and Node.js 22 or later. In Claude Code, run these one at a time:

```
/plugin marketplace add KarthiKumar-UEdev/visual-chat
/plugin install visual-chat@visual-chat-marketplace
/reload-plugins
```

Then, in any project:

```
/visual-chat:open
```

The first run downloads its dependencies. The GUI stops by itself about 10 minutes after you close its tab.

## Or install as a terminal command

```
npm install -g github:KarthiKumar-UEdev/visual-chat
visual-chat
```

`claude` itself is not changed.

## Good to know

- **Sign-in and cost:** it uses the Claude sign-in or `ANTHROPIC_API_KEY` already set up on your computer, and usage
  counts there. Anthropic does not allow third-party products to offer claude.ai sign-in without approval, so use an
  API key unless you have checked that your use is allowed.
- **Safety:** it listens only on `127.0.0.1`, and asks before Claude changes files or runs commands. Anything your
  Claude Code settings already allow runs without asking.
- **Undo** restores files Claude edited, not changes made by commands.

## License

[MIT](LICENSE)
