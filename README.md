# OpenCode Model Manager: test, find and manage AI models in OpenCode Desktop

**English** | [فارسی](README.fa.md)

[![Release](https://img.shields.io/github/v/release/sharpboy2000/opencode-model-manager)](https://github.com/sharpboy2000/opencode-model-manager/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A free, open-source **OpenCode plugin** for people with many models and providers. Test which models really work and how fast they answer, find new models, set a proxy for each one, and back everything up, in one window beside the model picker.

![OpenCode Model Manager showing new AI models that passed the test, with their response times](docs/new-models.jpg)

## Install

```sh
opencode plugin add github:sharpboy2000/opencode-model-manager
```

Restart OpenCode Desktop, open a project, and press **Enable** when it asks about Model Manager.

No `opencode` command on your computer? Add the plugin to `.config/opencode/opencode.jsonc` (or `opencode.json`) in your user folder. If the file already has a `plugins` list, add only the name to it.

```jsonc
{
  "plugins": ["github:sharpboy2000/opencode-model-manager"]
}
```

The button appears under the message box, beside the model picker:

![Model Manager button and proxy list beside the OpenCode model picker](docs/composer.jpg)

<details>
<summary>Install from the ZIP file</summary>

1. Download the ZIP from [Releases](https://github.com/sharpboy2000/opencode-model-manager/releases).
2. Extract it into the `.config` folder of your user folder, so that `.config/opencode-model-manager/package.json` exists.
3. Put `"../opencode-model-manager"` in the `plugins` list shown above, and restart OpenCode.

</details>

## Features

### Test every model and see why it fails

Test one model, a filtered list, or all of them, with or without a proxy. You see the response time of each working model and the reason for each failure: no credit, bad key, no access, too many requests, region blocked, and more.

![Model test results in OpenCode with the reason for each failure](docs/test-results.jpg)

### Find new models from your providers

Ask each provider for models that OpenCode does not list yet. Test them, then add all the working ones with one button.

### See all your providers in one list

Models are grouped by provider, with the number of models, working models and API keys. You can also sort by speed, price, context size or release date.

![AI providers in OpenCode with their model and API key counts](docs/providers.jpg)

### Combine filters

Filter by provider, test status, abilities (tools, reasoning, images, PDF, audio, video), price, context size, response time and release date, all at once.

| Status and failure reason | Abilities and price |
|---|---|
| ![Filter OpenCode models by test status](docs/filters-status.jpg) | ![Filter OpenCode models by abilities and price](docs/filters-abilities.jpg) |

### Switch models with the fastest connection

Double-click a model to see its results, choose its connection, and use it in this session or in all sessions of the project.

![Model details with response time, proxy and session buttons](docs/model-details.jpg)

### Add a custom provider

Give an address and an API key. The plugin detects OpenAI-compatible and Anthropic-compatible services and finds their models. Nothing is saved until you add the models you want.

![Add an OpenAI-compatible or Anthropic-compatible provider to OpenCode](docs/add-provider.jpg)

### Use a different proxy for each model

Add HTTP and SOCKS5 proxies, with a username and password if needed, and check their speed. Then set one for a single model or a whole provider.

![SOCKS5 proxy with its response time in OpenCode](docs/proxies.jpg)

![Add an HTTP or SOCKS5 proxy to OpenCode](docs/add-proxy.jpg)

You can test the same models with several proxies at once and compare:

![Test OpenCode models with and without a proxy](docs/test-with-proxy.jpg)

### Back up and restore models, API keys and proxies

Save the models you choose with their providers, keys and proxies, with an optional password. On another computer, open the file, test its models, and add only the ones you want. Nothing you already have is changed or deleted.

![Back up OpenCode models and API keys with a password](docs/backup.jpg)

![Restore OpenCode models from a backup file](docs/restore.jpg)

### English and Persian

![Model Manager in Persian](docs/models-fa.jpg)

## Questions

**Does testing cost money?**
Each test sends one small request for each model and connection, which may use credit. Nothing is tested until you start it. Finding new models uses no credit.

**Where are my API keys?**
On your computer. A key is sent only to its own provider, and never shown in the window. A backup file does hold your keys, so give it a password or keep it somewhere safe.

**Are proxy passwords encrypted?**
Not yet. They are saved without encryption in OpenCode's local data.

**Which versions work?**
It was built and tested with OpenCode Desktop 2.6.7 on Windows. It uses OpenCode's experimental interface API, so other versions may need an update.

**Is it safe to restore someone else's backup?**
A provider can run code on your computer. Restore only a backup you made or trust.

**Why do I see "Model Manager test" in OpenCode's list?**
It may show for a moment while models that are not added yet are being tested.

**How do I update?**
Run `opencode plugin update`, or replace the folder if you used the ZIP file, then restart OpenCode.

## Planned

- Turn models on and off, and turn off dead ones automatically
- Change the model of chosen sessions
- Generation speed and history charts
- Update from the About tab

Found a problem or have an idea? [Open an issue](https://github.com/sharpboy2000/opencode-model-manager/issues). If the plugin helps you, a star helps others find it.

## License

[MIT](LICENSE)
