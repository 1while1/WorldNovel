# Data and network behavior

WorldNovel stores authoring data in a local SQLite file. Local-first describes persistence and local retrieval computation; it is not a promise that all features are offline.

| Action | Information sent | Destination |
|---|---|---|
| Remote writing, agent calls, summaries and other model-assisted actions | Selected prompts, conversation messages, story context, or requested text | The OpenAI-compatible model provider configured by the user |
| Initial embedding-model setup | Model file download requests | `HF_ENDPOINT`, which defaults to `https://hf-mirror.com`; CI uses `https://huggingface.co` |
| Local embedding inference with cached files | No manuscript upload for embedding computation | Local Transformers.js runtime and model cache |
| Optional web search | Search query and the service request metadata | The configured search service |
| User-requested Zhuque text detection | The selected text and the detector credential | `ZHUQUE_ENDPOINT`, default `https://ai-gateway.edgeone.link/v1/providers/zhuque-text/classify` |
| Offline distillation CLI, when its LLM stages are explicitly run | Selected corpus chunks and prompts | The selected StepFun or Agnes provider |

An offline embedding cache does not make a remote writing model available offline. Review the provider's handling of submitted data before sending manuscripts. A local server also needs ordinary access controls: the application is intended for a trusted local environment, not an unprotected public endpoint.

## Credentials and local files

Application model keys are held in the local server database, so protect the database and its backups. Masked UI responses are not database encryption. Optional tools prefer environment variables such as `STEPFUN_API_KEY`, `AGNES_API_KEY`, and `ZHUQUE_API_KEY`. Some CLI tools retain compatibility with local key files; do not commit those files.

This source distribution includes no database, manuscripts, demo-story dataset, private corpus inventory or provider keys. Test fixtures are short synthetic inputs. Ignore rules and scans reduce accidental publication risk but do not prove that arbitrary future additions are safe. Review new fixtures, attachments, logs and screenshots before sharing them.

See [SECURITY.md](../SECURITY.md) for private vulnerability reporting and [distillation tooling](distillation.md) for the optional corpus monitor.
