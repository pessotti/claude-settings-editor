# Claude Settings Editor

Aplicativo para macOS que edita os arquivos de configuração do Claude Code (`settings.json`) por formulário. Cada chave mostra o tipo de dado, o valor default, o escopo e a descrição da [referência oficial de settings](https://code.claude.com/docs/en/settings-reference).

Projeto não oficial, sem vínculo com a Anthropic.

## O que o app faz

- Lista todas as chaves da referência, agrupadas por seção, com busca e filtros (definidas no arquivo, alteradas, fora do escopo).
- Edita `~/.claude/settings.json`, os arquivos `.claude/settings.json` e `.claude/settings.local.json` de um projeto, e as chaves de config global em `~/.claude.json`.
- Usa um editor por tipo: Boolean em três estados, enum em lista, número, texto, array (um item por linha) e JSON validado para objetos.
- Mantém as chaves que não conhece, a ordem das chaves e a indentação do arquivo.

## Como funciona

- **Referência**: o backend baixa `settings-reference.md` com `/usr/bin/curl` e interpreta os campos Scope, Type e Default de cada chave. O texto fica em cache por 24 horas em `~/Library/Application Support/dev.local.claude-settings-editor/`. Sem rede, o app usa o cache. O texto da documentação não faz parte deste repositório.
- **Gravação**: o app relê o arquivo, aplica só as chaves alteradas e grava com troca atômica. A versão anterior vai para a pasta `backups/` do mesmo diretório (últimas 20, permissão 0600).
- **Arquivos permitidos**: o backend só lê e grava `settings.json`, `settings.local.json`, `.claude.json` e `managed-settings.json`.

## Compilar

Requisitos: macOS, Rust e o Tauri CLI 2.

```bash
cargo install tauri-cli --version '^2' --locked
cd src-tauri
cargo tauri build
```

O app sai em `src-tauri/target/release/bundle/macos/Claude Settings Editor.app`.

## Testes

```bash
cd src-tauri
cargo test
```

Para rodar o parser sobre uma cópia local da referência:

```bash
REFERENCE_MD=/caminho/settings-reference.md cargo test -- --ignored --nocapture
```

## Estrutura

- `src-tauri/src/reference.rs`: download, cache e parser da referência.
- `src-tauri/src/files.rs`: leitura, aplicação das alterações, backup e gravação.
- `src-tauri/src/main.rs`: comandos Tauri.
- `ui/`: interface em HTML, CSS e JavaScript, sem etapa de build.

## Licença

[MIT](LICENSE).
