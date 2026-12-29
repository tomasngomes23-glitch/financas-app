# 💶 Finanças

App de finanças pessoais/casal. Sem servidor: é uma página estática (PWA) que lê e escreve
diretamente num repo GitHub **privado** com os dados em JSON. Abre-se no telemóvel ou PC e
os dois editam os mesmos dados.

## Arquitetura

| Repo | Visibilidade | Conteúdo |
|---|---|---|
| `financas-app` | público (precisa para GitHub Pages grátis) | esta pasta: `index.html`, `app.js`, ... — **sem dados** |
| `financas-dados` | **privado** | `config.json` + `data/AAAA-MM.json` (criados pela app) |

- Um ficheiro por mês → quase nunca há conflitos entre os dois; se houver, a app relê e volta a aplicar a alteração.
- O histórico de cada alteração fica nos commits do repo de dados (`Tomás: despesa Continente 45€`).
- Nada de dados fica no PC; o browser só guarda o token de login.

## Setup (uma vez)

1. **Repo de dados**: cria `financas-dados` no GitHub, **privado**, marcando "Add a README" (não pode estar vazio).
   Convida a tua namorada em *Settings → Collaborators*.
2. **Repo da app**: cria `financas-app` (público), faz push desta pasta, e ativa
   *Settings → Pages → Deploy from branch → main / root*. O URL fica `https://<user>.github.io/financas-app/`.
3. **Token de cada um** (cada pessoa faz o seu): GitHub → Settings → Developer settings →
   *Fine-grained tokens* → Generate:
   - Repository access: **Only select repositories → `financas-dados`**
   - Permissions → Repository → **Contents: Read and write**
4. Abrir o URL no telemóvel, preencher `dono/financas-dados`, o token e o nome. Para ficar como app:
   *Adicionar ao ecrã principal*.

## Uso

- **Resumo**: receitas/despesas/saldo do mês, por tipo (fixa/variável/pontual), secção e pessoa.
- **Movimentos**: lista com pesquisa e filtros; botão `+` para adicionar; toque para editar/apagar.
- **Fixas**: renda, internet, salário… "Gerar fixas do mês" cria-as todas de uma vez (sem duplicar).
- **Definições**: secções, tipos e pessoas editáveis; exportar/importar JSON.

## Importar histórico

Definições → Importar aceita `[{date:"2026-12-01", amount:12.5, kind:"despesa"|"receita", description, section, type, who}, ...]`
ou um ficheiro exportado pela app. Movimentos com o mesmo `id` são atualizados, não duplicados.

## Testar localmente

`python3 -m http.server 8080` nesta pasta e abrir `http://localhost:8080`.
