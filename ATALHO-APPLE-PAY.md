# Registo automático com o Apple Pay (iPhone)

Cada vez que pagas com um cartão da Carteira (Apple Pay), o iPhone corre um **Atalho** que
deixa um pequeno ficheiro na pasta `inbox/` do repo `financas-dados`. Quando abres a app, ela
lê a `inbox/`, cria os movimentos, categoriza-os e apaga os ficheiros.

> Não consegui testar o Atalho num iPhone daqui. O lado da app está testado com dados simulados.
> Os nomes exatos dos campos e dos botões podem variar um pouco com a versão do iOS.

## 1. Token só para o Atalho (1 min)

https://github.com/settings/personal-access-tokens/new

- Name: `financas-atalho`
- Repository access: **Only select repositories → `financas-dados`**
- Permissions → **Contents: Read and write**

Este token fica guardado dentro do Atalho no teu telemóvel. Se perderes o telemóvel, apaga-o em
https://github.com/settings/personal-access-tokens e gera outro.

## 2. Criar a automação (iPhone)

**Atalhos → Automação → + → Criar automação pessoal → Carteira (Transação)**

- Escolhe os cartões que queres registar (por exemplo Nordea e Revolut).
- Escolhe **Executar imediatamente** (sem pedir confirmação) e **Notificar quando executa**: desligado.
- Seguinte → **Novo atalho em branco**.

## 3. Ações do Atalho (por esta ordem)

1. **Formatar data** — Data atual → formato **ISO 8601** → resultado `DataISO`.
2. **Formatar data** — Data atual → formato **Personalizado** `yyyyMMddHHmmss` → `Carimbo`.
3. **Número aleatório** — entre 1000 e 9999 → `Aleatorio`.
4. **Texto** (o conteúdo do movimento). Escreve, inserindo as variáveis tocando no texto:

   ```
   {"merchant":"‹Comerciante›","amount":"‹Montante›","card":"‹Cartão ou passe›","who":"Tomás","date":"‹DataISO›"}
   ```

   - `‹Comerciante›`, `‹Montante›`, `‹Cartão ou passe›` vêm da **Entrada do Atalho** (a transação).
   - Muda `"who"` para o teu nome, **igual ao da app** (a tua namorada põe o dela).
5. **Codificar** (Base64) — o Texto do passo 4 → `Conteudo`.
6. **Obter conteúdo do URL**
   - URL: `https://api.github.com/repos/tomasngomes23-glitch/financas-dados/contents/inbox/‹Carimbo›-‹Aleatorio›.json`
   - Método: **PUT**
   - Cabeçalhos: `Authorization` = `Bearer ‹o teu token›` e `Accept` = `application/vnd.github+json`
   - Corpo do pedido: **JSON** com dois campos de texto: `message` = `wallet` e `content` = `‹Conteudo›`

## 4. Testar

Faz um pagamento pequeno (ou toca em "Executar" no Atalho com uma transação de teste). Em
https://github.com/tomasngomes23-glitch/financas-dados deve aparecer um ficheiro em `inbox/`.
Abre a app: os movimentos entram sozinhos (toast "1 movimento do Apple Pay").

## Como a app trata cada movimento

- **Moeda:** lida do montante (`kr`/`SEK`, `€`/`EUR`, `$`…). Se o montante vier sem símbolo, usa a
  moeda do cartão (Definições › Apple Pay) e, em último caso, a primeira moeda tua.
- **Categoria:** se o comerciante coincidir com uma regra (por exemplo `continente` → Alimentação),
  entra categorizado. Senão entra em **Outros** com a etiqueta **Rever**.
- **Aprender:** ao corrigires um movimento "Rever", fica marcada a opção *Lembrar a secção para
  esse comerciante*. À próxima vez, entra já certo.
- **Sem duplicados:** cada ficheiro dá um movimento com id fixo, por isso dois telemóveis a
  processar ao mesmo tempo não duplicam.

## Limitações

- Só apanha o que passa pela **Carteira** (toque com o telemóvel/relógio e Apple Pay online).
  Multibanco, MB Way, transferências, débitos diretos e compras online com o número do cartão
  **não** disparam o Atalho. Para esses, usa as **Fixas** (renda, subscrições) ou regista à mão.
- Estornos/reembolsos podem não disparar o Atalho, ou chegar como compra.
- Um comerciante com aspas (`"`) no nome estraga o ficheiro. A app ignora-o, deixa-o na `inbox/`
  e avisa ("item inválido").
- Só iPhone. No Android não existe equivalente oficial.
