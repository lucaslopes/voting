# Common Ground

Votação por nota e orçamento participativo para comunidades. Comece pelo [site](https://lucaslopes.github.io/voting/), consulte o [guia completo](https://lucaslopes.github.io/voting/#/how-it-works) ou siga as instruções abaixo para instalar o aplicativo que usa SyftBox. [Read in English](README.en.md).

O Common Ground é um protótipo. Use-o em consultas com pessoas de confiança, conheça os limites de privacidade descritos abaixo e não presuma que uma votação de demonstração tenha sido enviada pela rede.

## Escolha como participar

| Caminho | Como funciona | Comunicação entre pessoas |
| --- | --- | --- |
| Exemplos do site | Pratique uma votação por nota ou divida um orçamento; o resultado mostrado é simulado. | A prática fica neste navegador. |
| Comunidade no site | Crie ou importe uma votação em **Minhas votações**. | As pessoas trocam arquivos manualmente; a edição web não sincroniza via SyftBox. |
| App instalado com SyftBox | Cada pessoa executa o app local e usa uma identidade na mesma rede SyftBox. | Definições, votos cifrados e recibos são sincronizados conforme as permissões e a configuração da rede. |
| Demonstração local do app | Inicie o backend em modo de demonstração para explorar sua interface. | Dados sintéticos locais, sem participação em uma comunidade real. |

Instalar o site como aplicativo do navegador (PWA) cria uma experiência local da edição web; isso não instala nem conecta o SyftBox. O site e o app local têm interfaces e armazenamentos distintos.

## Experimentar pelo navegador

Abra [Common Ground](https://lucaslopes.github.io/voting/), escolha um exemplo e registre uma nota ou divisão de orçamento. O resultado é simulado. Em **Minhas votações**, você também pode criar uma votação para uma comunidade: compartilhe o arquivo da votação, peça a cada participante que o importe, vote e devolva o arquivo; quem organizou importa as respostas e encerra a votação para apurar.

Os dados ficam associados ao navegador e à origem do site. Outro navegador, dispositivo, domínio ou porta não compartilha automaticamente esses dados. Faça os backups disponíveis antes de limpar dados do navegador ou trocar de dispositivo. As cópias de organização contêm a chave de decifração: guarde-as em local seguro e não as distribua como arquivos de votação.

## Instalar o aplicativo com SyftBox

Este é o caminho para o app de rede, não a demonstração do site. Uma *datasite* é o espaço de dados associado à identidade de cada participante; o cliente SyftBox sincroniza os arquivos autorizados entre datasites. As pessoas precisam de clientes configurados para a mesma rede e instalações compatíveis.

### 1. Prepare as ferramentas

Em macOS ou Linux, instale Git, [SyftBox](https://syftbox-documentation.openmined.org/get-started) e [uv](https://docs.astral.sh/uv/getting-started/installation/). O script do projeto usa Python 3.12 para criar seu ambiente; ele pode ser preparado pelo `uv`. Verifique as ferramentas no terminal:

```sh
git --version
uv --version
syftbox --help
syftbox app install --help
```

Configure e autentique seu cliente seguindo o guia do SyftBox. Mantenha-o em execução durante a instalação e a sincronização; se ele ocupar um terminal, abra outro para os comandos seguintes. A disponibilidade da rede, a configuração do relay e as versões dos clientes podem afetar a comunicação. Os comandos e telas variam entre versões: consulte a ajuda do seu cliente.

### 2. Baixe e instale

Em outro terminal, escolha um diretório que ainda não contenha uma pasta `syftbox-voting` e execute:

```sh
mkdir -p "$HOME/Code/common-ground-install"
git clone https://github.com/lucaslopes/voting.git "$HOME/Code/common-ground-install/syftbox-voting"
syftbox app install "$HOME/Code/common-ground-install/syftbox-voting"
syftbox app list
```

O clone usa a branch padrão `main`. A pasta é nomeada `syftbox-voting`; o app usa esse nome como namespace padrão. Confira se o cliente aceitou a instalação e como ele apresenta o app. A opção de instalar a partir de um caminho local depende da versão do cliente; se ela não for aceita, consulte `syftbox app install --help` e as instruções oficiais de sua versão. Não reinstale sobre dados existentes sem antes fazer backup e verificar como seu cliente trata uma instalação anterior.

O CLI Python SyftBox 0.2.11 aceitou e listou uma cópia local em uma configuração sintética isolada. Ele cria um link para essa cópia: mantenha a pasta no lugar. A partir do app instalado por esse link, `./run.sh` também iniciou sem `VOTING_DEMO` com uma configuração sintética, e `/health` retornou sucesso. O cliente e o relay estavam inativos: esses ensaios não comprovam autenticação ou sincronização em rede, nem compatibilidade com todas as versões do cliente.

### 3. Abra e confira

Abra o endereço local atribuído ao app pelo cliente SyftBox e confira a identidade mostrada na página. A porta é atribuída pelo cliente; `http://127.0.0.1:8080/` é o padrão somente quando `run.sh` é executado diretamente sem `SYFTBOX_ASSIGNED_PORT`. O endpoint local `/api/health` fornece informações de estado do app; mantenha esses dados no seu dispositivo.

Esse roteiro descreve a instalação pretendida pelo projeto. A compatibilidade do cliente, do relay e do fluxo de votação precisa ser verificada no ambiente de cada comunidade; uma página aberta localmente, sozinha, não comprova entrega de votos a outras máquinas.

## Organizar e votar no app de rede

1. **Organizador:** abra sua instalação e crie uma decisão por nota ou orçamento. A definição é disponibilizada para sincronização.
2. **Participante:** abra sua própria instalação conectada à mesma rede, aguarde a decisão aparecer, selecione sua resposta e envie o voto.
3. **Participante:** acompanhe o estado. **Em fila** significa que ainda se aguarda entrega e confirmação; **recebido** significa que o organizador confirmou o recebimento; **contado** aparece após a apuração. Se houver falha, confira a conexão e siga a mensagem do app.
4. **Organizador:** aguarde os recibos e o recebimento dos votos esperados antes de encerrar. O fechamento é definitivo e exclui votos que chegarem depois. No fluxo padrão, são necessários pelo menos três votos válidos recebidos para publicar o resultado; abaixo desse mínimo, o resultado fica retido.
5. Os participantes aguardam a sincronização do resultado. A confirmação de recebimento não equivale à inclusão no resultado final.

Os recursos de orçamento multinível e laboratório devem ser considerados experimentais. A disponibilidade de uma tela ou demonstração não comprova um fluxo completo de produção.

## Privacidade e cópias de segurança

No app de rede padrão, a interface envia a escolha ao backend local, que a cifra antes do transporte. Definições e resultados publicados são públicos para quem tiver acesso; o voto cifrado e seu recibo seguem pelo mecanismo de sincronização configurado. A rede e seus operadores podem observar metadados. Na edição web, os votos da comunidade são cifrados no navegador e compartilhados por arquivos.

Quem cria uma votação mantém a chave privada e pode decifrar votos individuais fora do fluxo normal. A criptografia e o mínimo de votos não garantem anonimato ou sigilo absoluto, especialmente em grupos pequenos. A segurança depende também do dispositivo, dos participantes, das permissões e do relay. Guarde o backup da organização fora dos diretórios sincronizados e em local seguro; perder a chave pode impedir a apuração. Não publique backups, credenciais ou logs que contenham dados privados.

## Se algo não funcionar

| Sintoma | Verificação ou ação |
| --- | --- |
| `git`, `uv` ou `syftbox` não encontrado | Reabra o terminal após instalar e confirme com os comandos de versão/ajuda acima. |
| App não aparece | Confira a saída da instalação, `syftbox app list`, o caminho fornecido e a documentação da sua versão do cliente. |
| Página local não abre | Verifique se cliente e app estão em execução e use a porta atribuída, não necessariamente `8080`. |
| Decisão ou recibo não aparece | Confira que todos estão na mesma rede, com app compatível e clientes em execução; permita tempo para sincronização. Não trate “em fila” como entrega confirmada. |
| Votação encerrada sem resultado | Confira se três votos válidos foram recebidos antes do fechamento; abaixo do mínimo, o resultado é retido. |
| Dados do site não aparecem | Confira navegador, dispositivo e endereço usados. Dados locais não são automaticamente transferidos; restaure uma cópia apropriada, se houver. |

## Desenvolvimento e estrutura

```text
voting/main
├── web/ ── build do GitHub Actions ──> GitHub Pages ──> navegador
└── app.py + voting/ + assets/ + run.sh ──> app local com SyftBox
```

`web/` contém a aplicação Vue, testes e armazenamento no navegador. `app.py` expõe o serviço local; `voting/` contém regras e persistência; `assets/` contém a interface servida pelo app local; `run.sh` prepara o ambiente Python e inicia o serviço. GitHub Pages hospeda somente os arquivos estáticos produzidos em `web/dist`, não o backend.

Para desenvolver a edição web, use Node.js 24 e, a partir da raiz do clone:

```sh
cd web
npm ci
npm run dev
```

Abra o endereço mostrado pelo Vite. Para validar e gerar o site estático:

```sh
npm test
npm run build
npm run preview
```

O preview serve o build; ele não inicia SyftBox. O workflow `.github/workflows/pages.yml` testa, compila e publica a edição web quando há push para `main` ou execução manual.

Para explorar o backend sem um cliente configurado, a partir da raiz do clone:

```sh
VOTING_DEMO=1 ./run.sh
```

Abra `http://127.0.0.1:8080/` se nenhuma outra porta tiver sido configurada. Pare o processo com `Ctrl+C`. Em uma cópia limpa, esse comando inicializou com `uv` 0.8.11 e Python 3.12.11; `/health` retornou sucesso. O modo demonstração usa dados sintéticos locais; isso não confirma participação em rede. Para execução direta com um cliente já configurado, `./run.sh` usa a configuração disponível do SyftBox. `VOTING_PYTHON`, quando definido, deve apontar para um interpretador absoluto executável com as dependências instaladas; `VOTING_PRIVATE_DIR` permite escolher uma pasta privada fora das datasites sincronizadas.

Antes de contribuir ou solicitar trabalho a um agente, execute `git status -sb`, confira a branch e preserve alterações existentes. Não presuma que arquivos de outro checkout ou testes não presentes nesta árvore façam parte da versão publicada. Valide mudanças no snapshot entregue e registre claramente o que foi ou não testado.

## Referências

- [Guia inicial do SyftBox](https://syftbox-documentation.openmined.org/get-started) e [estrutura de uma datasite](https://syftbox-documentation.openmined.org/reference/datasite-structure)
- [Instalação do uv](https://docs.astral.sh/uv/getting-started/installation/)
- [FastSyftBox](https://github.com/OpenMined/fastsyftbox)
- [Licença GPL-3.0](LICENSE)
