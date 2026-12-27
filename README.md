# Model Manager for OpenCode Desktop

[فارسی](README.fa.md)

See which of your models work, how fast they answer, and which proxy each one needs, in one window beside the model picker.

![Working models with their answer times](docs/models.jpg)

## What it does

- **Test models.** Test one, some or all of them, with or without a proxy. Each result shows the answer time, or why the model failed: no credit, bad key, region blocked and so on.
- **Filter.** Combine provider, status, abilities, price, context size, answer time and release date.
- **Find new models.** Ask your providers for models OpenCode does not list yet, test them, then add the ones that work.
- **Add a provider.** Give an address and a key. The plugin finds the models of OpenAI-compatible and Anthropic-compatible services.
- **Use proxies.** Set an HTTP, HTTPS or SOCKS5 proxy for one model or a whole provider.
- **Back up and restore.** Save the models you choose with their providers, keys and proxies. Restoring only adds what is missing.
- **English and Persian.**

![The status filter](docs/filters.jpg)

## Requirements

OpenCode Desktop 2.6.7. The plugin was built and tested with this version, on Windows. It uses OpenCode's experimental interface API, so another version may need an update.

## Install

1. Download `opencode-model-manager-0.1.0.zip` from [Releases](https://github.com/sharpboy2000/opencode-model-manager/releases).
2. Extract it into the `.config` folder of your user folder, so that this file exists:
   - Windows: `C:\Users\<you>\.config\opencode-model-manager\package.json`
   - macOS and Linux: `~/.config/opencode-model-manager/package.json`
3. Open `.config/opencode/opencode.jsonc` (or `opencode.json`) in the same user folder and add the plugin. If the file already has a `plugins` list, add only the path to it.

   ```jsonc
   {
     "plugins": ["../opencode-model-manager"]
   }
   ```

4. Restart OpenCode Desktop, open a project, and press **Enable** when it asks about Model Manager.

The button appears beside the model picker, under the message box, with the proxy of the current model next to it:

![The button and the proxy list under the message box](docs/composer.jpg)

To update, replace the folder with the one from the new release and restart OpenCode.

## Good to know

- A test sends one small request for each model and connection. This may use credit. Nothing is tested until you start it.
- Test results, keys and proxies stay on your computer. A key is sent only to its own provider.
- Proxy passwords are saved without encryption in OpenCode's local data.
- A backup file holds your keys. Give it a password, or keep it somewhere safe.
- A provider can run code on your computer. Restore only a backup you made or trust.
- While models that are not added yet are being tested, "Model Manager test" may show for a moment in OpenCode's own list.

## Not in this version

- Turning models on and off, or turning off dead ones automatically
- Changing the model of chosen sessions (this session and all sessions work)
- Generation speed
- Updating from the About tab

## License

[MIT](LICENSE)
