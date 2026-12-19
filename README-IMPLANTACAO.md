# Onyx Surf — servidor online de salas: como colocar no ar

Este servidor é um programa pequeno em Node.js. Ele cria as salas com código
de 6 caracteres, controla quem está pronto, sorteia a `seed` da corrida e
repassa a posição dos jogadores e dos bots entre os celulares/PCs da sala.
Ele **não** guarda contas nem resultados: as salas ficam só na memória e
somem quando o servidor reinicia.

Você tem dois caminhos gratuitos:

- **Opção A — Oracle Cloud Always Free** (recomendada para valer): uma VM
  gratuita para sempre, com seu domínio e `wss://` (WebSocket seguro).
  Dá um pouco mais de trabalho na primeira vez.
- **Opção B — Render gratuito**: mais rápido de subir, mas o serviço
  "dorme" quando ninguém usa e a primeira conexão pode demorar ~1 minuto
  para acordar. Bom para testar.

> Importante: jogo publicado na web (HTML5) ou em lojas geralmente exige
> conexão segura (`wss://`). `ws://` puro só funciona em teste local ou
> build de desenvolvimento. Por isso a Opção A usa o Caddy, que gera o
> certificado HTTPS gratuito sozinho.

---

## Testar no seu computador antes (2 minutos)

Pré-requisito: Node.js 20 ou mais novo instalado (https://nodejs.org).

```bash
cd server-online
npm install
npm test        # roda o teste automático com clientes simulados
npm start       # sobe o servidor na porta 8080
```

Com o servidor rodando, abra no navegador `http://localhost:8080/health`.
Deve responder algo como `{"ok":true,"rooms":0,"players":0}`.
No jogo, o endereço local de teste é `ws://localhost:8080`.

---

## Opção A — Oracle Cloud Always Free (VM + domínio + wss)

### 1. Criar a VM gratuita

1. Crie a conta em https://www.oracle.com/cloud/free/ (pede cartão para
   verificação, mas os recursos "Always Free" não são cobrados).
2. No painel: **Compute → Instances → Create instance**.
3. Imagem: **Ubuntu 24.04**. Shape: um dos marcados **Always Free**
   (ex.: `VM.Standard.E2.1.Micro` ou `VM.Standard.A1.Flex`).
4. Baixe a chave SSH que o painel oferece (ou envie a sua chave pública)
   e guarde o arquivo `.key`. Anote o **IP público** da VM.
5. Crie a instância e espere ficar "Running".

### 2. Liberar as portas 80 e 443 na Oracle

Sem isso o Caddy não consegue o certificado nem receber jogadores.

1. Na página da instância, clique na **subnet** (VCN) → **Security Lists**
   → lista padrão → **Add Ingress Rules**.
2. Adicione duas regras: origem `0.0.0.0/0`, protocolo TCP, porta de
   destino **80**; e outra igual com porta **443**.
3. Não precisa liberar a 8080: ela fica só dentro da VM.

### 3. Apontar o domínio para a VM

No painel do seu domínio (Registro.br, Cloudflare etc.), crie um registro
**A**: nome `jogo` (fica `jogo.seudominio.com.br`), valor = IP público da VM.
Espere alguns minutos para propagar.

### 4. Entrar na VM e instalar Node e Caddy

```bash
ssh -i caminho/da/chave.key ubuntu@IP_PUBLICO_DA_VM

# Node.js 24 (NodeSource)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs

# Caddy (servidor que faz o HTTPS/wss)
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update && sudo apt-get install -y caddy
```

A imagem Ubuntu da Oracle também tem um firewall interno. Libere 80/443 nele:

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

(Se o comando `netfilter-persistent` não existir:
`sudo apt-get install -y iptables-persistent` e rode o `save` de novo.)

### 5. Enviar o servidor para a VM

Do seu computador, na pasta `server-online`:

```bash
# empacota sem a pasta node_modules (ela é recriada na VM)
zip -r onyx-surf-server.zip . -x "node_modules/*"
scp -i caminho/da/chave.key onyx-surf-server.zip ubuntu@IP_PUBLICO_DA_VM:~/
```

Na VM:

```bash
sudo useradd --system --home /opt/onyx-surf-server --shell /usr/sbin/nologin onyxsurf
sudo mkdir -p /opt/onyx-surf-server
sudo unzip -o ~/onyx-surf-server.zip -d /opt/onyx-surf-server
cd /opt/onyx-surf-server
sudo npm install --omit=dev
sudo chown -R onyxsurf:onyxsurf /opt/onyx-surf-server
```

### 6. Ligar o servidor como serviço (systemd)

```bash
which node   # confira: deve ser /usr/bin/node (o .service usa esse caminho)
sudo cp /opt/onyx-surf-server/onyx-surf-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now onyx-surf-server
systemctl status onyx-surf-server     # deve estar "active (running)"
curl http://127.0.0.1:8080/health     # deve responder {"ok":true,...}
```

O serviço já roda com `HOST=127.0.0.1` (só a própria VM acessa a porta
8080) e reinicia sozinho se cair ou se a VM reiniciar.

### 7. Ligar o Caddy (HTTPS + wss)

Edite o domínio no arquivo e instale:

```bash
sudo nano /opt/onyx-surf-server/Caddyfile   # troque jogo.seudominio.com.br
sudo cp /opt/onyx-surf-server/Caddyfile /etc/caddy/Caddyfile
sudo systemctl restart caddy
```

Teste de qualquer lugar: abra `https://jogo.seudominio.com.br/health`.
Se responder `{"ok":true,...}`, está no ar. **No jogo, use o endereço:**

```
wss://jogo.seudominio.com.br
```

### Atualizar o servidor depois

Repita o passo 5 (enviar zip novo, `npm install --omit=dev`, `chown`) e:

```bash
sudo systemctl restart onyx-surf-server
journalctl -u onyx-surf-server -f    # ver os logs ao vivo
```

---

## Opção B — Render gratuito (sem VM)

O arquivo `render.yaml` desta pasta já descreve o serviço.

### Pelo repositório (recomendado)

1. Suba **esta pasta** (`server-online`) para um repositório no GitHub
   (pode ser privado). O `render.yaml` precisa estar na raiz do
   repositório; se o repositório tiver outras pastas, use a opção
   "Root Directory" do Render apontando para `server-online`.
2. Em https://render.com, crie a conta e clique em
   **New → Blueprint**, conecte o repositório. O Render lê o
   `render.yaml` e cria o Web Service gratuito `onyx-surf-server`.
   (Alternativa manual: **New → Web Service**, runtime **Node**,
   Build Command `npm install`, Start Command `npm start`, plano **Free**.)
3. Não defina a variável `PORT`: o Render define sozinho e o servidor lê.
4. Ao terminar o deploy, o Render mostra um endereço como
   `https://onyx-surf-server.onrender.com`. Confira
   `https://onyx-surf-server.onrender.com/health`.

**No jogo, use o mesmo endereço trocando `https` por `wss`:**

```
wss://onyx-surf-server.onrender.com
```

Limitações do plano gratuito do Render: o serviço dorme após ~15 minutos
sem uso (a primeira conexão leva até ~1 minuto para acordar — avise os
jogadores ou faça um `ping` antes), e só roda **uma** instância (o que é
obrigatório aqui, porque as salas ficam na memória de um único processo).

> Sem repositório: o Render não aceita upload de zip direto para Web
> Service. Nesse caso, crie um repositório (mesmo que só com esta pasta)
> ou use a Opção A enviando o zip por `scp`, como no passo 5.

---

## Docker (opcional)

```bash
docker build -t onyx-surf-server .
docker run -d --name onyx-surf-server -p 8080:8080 --restart unless-stopped onyx-surf-server
```

Atrás de um domínio com HTTPS, coloque o Caddy na frente igual à Opção A
(proxy para `127.0.0.1:8080`) e use `wss://seu-dominio`.

---

## Resumo do protocolo (para o cliente Godot)

JSON sobre WebSocket, um objeto por mensagem.

Cliente → servidor: `create` (name, color, max_players 2–4, bots_enabled,
bot_count 0–3), `join` (code, name, color), `ready` (ready), `start` (só o
host, todos prontos), `state` (dist, lane, x, y, state, alive, finished,
coins, score, speed), `event` (died/finished/turbo/brake + dist, coins,
score), `bot_state` (só o host transmite os bots), `leave`, `ping`.

Servidor → cliente: `welcome` (id), `room` (code, host_id, roster, config)
a cada mudança, `error` (message em português), `start` (seed, host_id,
roster, config), `state`/`event`/`bot_state` repassados com `from`,
`peer_left` (id, name), `pong`.

Regras do servidor: código de 6 caracteres sem `0/O/1/I`; nome até 16
caracteres; mensagem até 16 KB; `state`/`bot_state` aceitos até ~30 por
segundo por cliente (o excesso é descartado); sala cheia ou corrida já
iniciada recusam a entrada; se o host sair, o próximo jogador vira host;
salas vazias são apagadas.

## Limitações conhecidas

- Um único processo guarda todas as salas na memória: não rode duas
  cópias atrás do mesmo endereço, e reiniciar derruba as salas abertas.
- Sem contas, sem ranking persistente e sem anti-cheat: o servidor confia
  nas posições que cada cliente envia (normal para jogo entre amigos).
- O host é quem simula e transmite os bots; se o host cair no meio da
  corrida, os bots param (o próximo jogador vira host da sala).
