# Protótipo: Mark Suite, assistente de gestão no WhatsApp para o MarkSuite ERP

Mesma arquitetura do protótipo `autoMonstro` (agente Gemini com *function calling*, SQLite sem dependências, simulador de WhatsApp,
webhook da Meta, rotina em segundo plano), mas em vez de vender cadeiras a **opera as regras de negócio do `marksuite-laravel`**:
facturação fiscal angolana, contabilidade, cobrança, CRM, decisões e projectos. O assistente chama-se "Mark Suite", como o ERP que opera.

## Rodar
1. Preencha `GEMINI_API_KEY` no `.env` (copie de `.env.example`).
2. `npm start` e abra http://localhost:3000. Escolha no topo **com quem** está a falar (Director-Geral, CFO, Comercial ou número desconhecido).
3. Experimente: "Como está a empresa hoje?", "Facturas vencidas", "Emite uma factura de 3 dias de formação à Joana Pereira", "Regista o pagamento da FT 2026/0002 com encargos de mora".
4. `npm test` corre 20 testes das regras de negócio e da camada do agente (não precisam de chave nem de rede). `npm run seed` recria os dados de demonstração.

Na primeira execução cria dados de demonstração (empresa, clientes, facturas vencidas/parciais, oportunidades, decisões, projectos). A rotina de
cobrança pode logo "enviar" lembretes aos clientes de demonstração; ficam SIMULADOS em `data/outbox.log`.

## O que o MarkSuite oferece (análise do `marksuite-laravel`) e o que o Mark Suite cobre

ERP multi-empresa (Laravel 12, isolamento por `tenantId`), 5 perfis com RBAC de escrita (Director-Geral, CFO, Comercial, Projectos, Pessoas).

| Módulo do MarkSuite | Regras portadas | Ferramentas do Mark Suite |
|---|---|---|
| **Facturação** (10 tipos: FT FR FA ND AF FG NC PF GT EN) | cálculo (desconto linha/global, IVA 14% por linha, regimes sem IVA, retenção, IVA cativo), rascunho → emissão, numeração `FT 2026/0001`, **hash SHA-256 encadeado** por empresa+tipo, assinatura RSA opcional, imutabilidade, anulação por **nota de crédito**, FR nasce paga, conversão PF/EN → FT, validações de GT/EN | `create_document` `emit_document` `cancel_document` `convert_document` `list_invoices` `get_document` |
| **Recebimentos e mora** | pagamento total/parcial, métodos, valor ≤ em aberto, recibo `RC`, multa + juros de mora pro-rata com carência | `register_payment` `get_settings` `set_settings` |
| **Notificações / cobrança** | eventos EMITIDA, A_VENCER, VENCIDA, PARCIAL, PAGA; lembretes 08h–19h Luanda, ≤ 4 avisos de atraso com 7 dias de intervalo; ligação pública assinada (HMAC, com o tenant) | `send_notification` `run_collections` + rotina automática |
| **Contabilidade** | partidas dobradas, plano de contas, lançamentos equilibrados só em contas analíticas, estorno, balancete, DRE, balanço, razão, IVA a pagar e imposto industrial estimado | `accounting_report` `post_entry` `reverse_entry` |
| **Conformidade fiscal** | prazos (IVA, SAF-T, inventário, facturação electrónica), verificação de emitente/NIF/sequência/hash | `fiscal_overview` |
| **CRM** | fases, prioridade e AGS (pesos do original), funil, avançar (+15 prob.), ganhar → memória corporativa, propostas paradas | `list_opportunities` `save_opportunity` `advance_opportunity` `lose_opportunity` |
| **Decisões + memória** | justificação obrigatória, só Director-Geral, adiar 1 dia, regista memória | `list_decisions` `decide` |
| **Projectos** | risco (%) e estado calculados, conclusão a 100% | `list_projects` `save_project` |
| **Centro de comando / Central de análise** | KPIs diários, comparação com N dias, alertas Alta/Média por limiar | `dashboard` `alerts` + retrato diário |
| Clientes e artigos | validação de NIF/BI, e-mail e telefone angolano | `find_contact` `save_contact` `find_items` |

**Fora do âmbito desta versão** (existem no MarkSuite, o Mark Suite diz que não faz): contas a pagar e despesas, RH/processos, OKR, universidade,
prospecção por IA, segurança (2FA, bloqueio de IPs), registo de novas empresas, SAF-T e submissão à AGT. O módulo de facturação **não está validado pela AGT**
(aviso herdado do original).

## O que mudou face ao autoMonstro

| autoMonstro (loja) | Mark Suite (MarkSuite) |
|---|---|
| Cliente anónimo no WhatsApp | **Utilizador identificado pelo número** (`users`: tenant + perfil). Número desconhecido: resposta fixa, sem chamar o modelo |
| `save_customer` valida CPF/CNPJ antes de gerar o Pix | `save_contact` valida NIF/BI; `emit_document` só emite com cliente e linhas válidas |
| `create_checkout` + Pix Mercado Pago | `create_document` → `emit_document`; o "pagamento" é `register_payment` com lançamento contabilístico |
| `check_order`: nunca confirmar pagamento sem a API | **Confirmação em 2 passos no código** (ver abaixo): nada que escreve ou contacta clientes executa sem confirmação do utilizador |
| Expiry watcher (pedido expira em 5 min) | `scheduler.js`: retrato diário de KPIs, cobrança horária, alertas Altos enviados à direcção |
| Só leitura do catálogo | RBAC de escrita por perfil (`Perms` do original) aplicado no servidor, não só no prompt |
| `show_products` envia fotos | cartões de documento e de painel |
| Webhook Mercado Pago | página pública `/d/<token>` do documento (token assinado com tenant) |

### Confirmação em 2 passos
`emit_document`, `cancel_document`, `register_payment`, `send_notification`, `run_collections`, `post_entry`, `reverse_entry`, `advance/lose_opportunity`, `decide` e
`set_settings` respondem na 1.ª chamada com `confirmacao_necessaria` + resumo do efeito (totais, mora, notificações que seriam enviadas). Só executam se a
**mesma chamada, com os mesmos argumentos, se repetir numa mensagem posterior do utilizador** (`guard` em `src/agent.js`). Alterar um argumento volta a pedir
confirmação; repetir na mesma mensagem não conta. Os rascunhos não precisam de confirmação (não têm efeito fiscal).

## Estrutura
- `src/agent.js`: persona, regras no prompt e ferramentas (Gemini), RBAC, confirmação em 2 passos
- `src/rules.js`: regras puras (cálculo fiscal, mora, hash, prazos, NIF, risco de projecto, pontuações CRM, permissões)
- `src/billing.js`: rascunho, emissão, recebimentos, anulação por NC, conformidade · `src/accounting.js`: razão e relatórios
- `src/notify.js`: mensagens, rotina de cobrança, ligação pública assinada · `src/crm.js`: CRM, decisões, memória, projectos
- `src/analytics.js`: KPIs, comparação e alertas · `src/masterdata.js`: clientes, artigos, dados fiscais da empresa
- `src/db.js`: SQLite (`users`, `docs` por `kind`+`tenant_id`, `counters`, `settings`, `sessions`) · `src/store.js`: sessões em memória + persistência
- `src/whatsapp.js` + `src/wa-api.js`: webhook da Meta e envio · `src/scheduler.js`: rotinas · `src/server.js`: HTTP · `src/seed.js`: dados de demonstração
- `public/index.html`: simulador de WhatsApp · `test/`: testes (`node --test`)

## Modo híbrido (menu, botões e perguntas frequentes)

O agente de vendas responde primeiro **sem IA**: `src/router.js` reconhece saudações, escolhas de botões/listas e perguntas frequentes e responde com os textos de `data/faq.json`. Só o texto livre que nenhuma regra apanha vai para o modelo (Gemini). Sem `GEMINI_API_KEY`, o agente continua a funcionar pelo menu.

- **Mudar uma resposta**: edite o texto em `data/faq.json` e reinicie. Entradas com `"resposta": null` ainda não têm informação confirmada: o agente diz que um colega confirma (preencha-as quando tiver a resposta).
- **Preços** vêm de `data/sales-kb.json` (`precos`); a lista de módulos de cada plano está em `faq.json` (`planos`).
- **`SITE_URL`** (.env): endereço usado no link do teste grátis (`{site}/home/teste`).
- **Falar com a equipa**: com IA, ela recolhe os dados e faz o cadastro; sem IA, a equipa é avisada na hora com o número do cliente e o lead fica registado (`/r`, `/devolver` funcionam).
- O simulador (`/`) mostra os botões e as listas.
- **Produção**: ponha `SEED_DEMO=0` no `.env` antes do primeiro arranque. Sem isso, um banco vazio recebe dados de demonstração (utilizadores fictícios), e com um `WA_TOKEN` real o agente podia enviar mensagens a esses números.

## WhatsApp real
Preencha `WA_TOKEN`, `WA_PHONE_NUMBER_ID`, `WA_VERIFY_TOKEN`, `WA_APP_SECRET` e `PUBLIC_URL` (túnel). O webhook `/webhook/whatsapp` recusa pedidos
sem assinatura válida. Os números dos utilizadores têm de existir em `users` (formato `244923000001`); sem isso o Mark Suite não responde com dados.
Os lembretes aos **clientes** do ERP só saem de verdade com WhatsApp configurado; sem ele ficam SIMULADOS. Fora da janela de 24 h da Meta, mensagens iniciadas
pela empresa exigem *templates* aprovados (o ERP original usa `WHATSAPP_TPL_*`; aqui o envio é texto livre, adequado ao protótipo).

## Limitações conhecidas
- Protótipo: dados em SQLite local, sem login além do número de WhatsApp (em produção, confirmar o número por código/convite).
- O isolamento por tenant está nas consultas (`tenant_id`) e testado, mas não há UI de registo de empresas.
- A validação de NIF/BI é de **formato** (sem dígito de controlo público); a conformidade AGT não está certificada.
- Não foi testado contra o Gemini real nesta sessão (sem chave); a camada de ferramentas e as regras estão cobertas por testes sem modelo.## Dois agentes na mesma linha de WhatsApp
O sistema escolhe pelo número de quem escreve:

| Quem escreve | Agente | Ficheiro |
|---|---|---|
| Número que **não** é utilizador do ERP (ex.: veio do anúncio) | **Agente de vendas** (nome em `SALES_AGENT_NAME`, por defeito "Vendas MarkSuite") | `src/sales.js` + `data/sales-kb.json` + `data/modules.json` |
| Número em `users` (Director-Geral, CFO, ...) | **Mark Suite**, assistente de gestão do ERP | `src/agent.js` |
| Número em `OWNER_PHONES` | o dono: recebe os avisos de fecho e usa `/leads`, `/devolver <nº>`, `/contactado`, `/convertido`, `/perdido` | `src/sales.js` |

**Agente de vendas.** Fluxo consultivo: abertura ligada ao anúncio (a Meta envia `referral` com o título/texto do anúncio Click-to-WhatsApp) → descoberta da
dor → apresentação de 1–3 módulos e diferenciais relevantes → tratamento de objecções → cadastro com consentimento (Lei n.º 22/11) → fecho com passagem a uma pessoa.
O lead é pontuado (urgência, decisor, nº de utilizadores, módulos, dados completos) em QUENTE/MORNO/FRIO e o dono recebe o resumo com a dor, o sistema que usa hoje,
o anúncio de origem e o link `wa.me`. **Honestidade por desenho:** não cita preços, não afirma certificação AGT (a facturação ainda não está validada),
não inventa clientes/depoimentos e não compara funcionalidades de concorrentes, porque esses dados não existem no repositório; compara só por critérios reais do MarkSuite.
Para alterar argumentos, objecções e diferenciais edite `data/sales-kb.json` (sem tocar em código). Só tem 5 ferramentas e nunca acede a dados de empresas.
Depois do fecho o agente deixa de responder àquele cliente (limite de 40 mensagens/hora por número).

## O que o MarkSuite oferece (análise do `marksuite-laravel`) e o que o Mark Suite cobre

ERP multi-empresa (Laravel 12, isolamento por `tenantId`), 5 perfis com RBAC de escrita (Director-Geral, CFO, Comercial, Projectos, Pessoas).

| Módulo do MarkSuite | Regras portadas | Ferramentas do Mark Suite |
|---|---|---|
| **Facturação** (10 tipos: FT FR FA ND AF FG NC PF GT EN) | cálculo (desconto linha/global, IVA 14% por linha, regimes sem IVA, retenção, IVA cativo), rascunho → emissão, numeração `FT 2026/0001`, **hash SHA-256 encadeado** por empresa+tipo, assinatura RSA opcional, imutabilidade, anulação por **nota de crédito**, FR nasce paga, conversão PF/EN → FT, validações de GT/EN | `create_document` `emit_document` `cancel_document` `convert_document` `list_invoices` `get_document` |
| **Recebimentos e mora** | pagamento total/parcial, métodos, valor ≤ em aberto, recibo `RC`, multa + juros de mora pro-rata com carência | `register_payment` `get_settings` `set_settings` |
| **Notificações / cobrança** | eventos EMITIDA, A_VENCER, VENCIDA, PARCIAL, PAGA; lembretes 08h–19h Luanda, ≤ 4 avisos de atraso com 7 dias de intervalo; ligação pública assinada (HMAC, com o tenant) | `send_notification` `run_collections` + rotina automática |
| **Contabilidade** | partidas dobradas, plano de contas, lançamentos equilibrados só em contas analíticas, estorno, balancete, DRE, balanço, razão, IVA a pagar e imposto industrial estimado | `accounting_report` `post_entry` `reverse_entry` |
| **Conformidade fiscal** | prazos (IVA, SAF-T, inventário, facturação electrónica), verificação de emitente/NIF/sequência/hash | `fiscal_overview` |
| **CRM** | fases, prioridade e AGS (pesos do original), funil, avançar (+15 prob.), ganhar → memória corporativa, propostas paradas | `list_opportunities` `save_opportunity` `advance_opportunity` `lose_opportunity` |
| **Decisões + memória** | justificação obrigatória, só Director-Geral, adiar 1 dia, regista memória | `list_decisions` `decide` |
| **Projectos** | risco (%) e estado calculados, conclusão a 100% | `list_projects` `save_project` |
| **Centro de comando / Central de análise** | KPIs diários, comparação com N dias, alertas Alta/Média por limiar | `dashboard` `alerts` + retrato diário |
| Clientes e artigos | validação de NIF/BI, e-mail e telefone angolano | `find_contact` `save_contact` `find_items` |

**Fora do âmbito desta versão** (existem no MarkSuite, o Mark Suite diz que não faz): contas a pagar e despesas, RH/processos, OKR, universidade,
prospecção por IA, segurança (2FA, bloqueio de IPs), registo de novas empresas, SAF-T e submissão à AGT. O módulo de facturação **não está validado pela AGT**
(aviso herdado do original).

## O que mudou face ao autoMonstro

| autoMonstro (loja) | Mark Suite (MarkSuite) |
|---|---|
| Cliente anónimo no WhatsApp | **Utilizador identificado pelo número** (`users`: tenant + perfil). Número desconhecido: resposta fixa, sem chamar o modelo |
| `save_customer` valida CPF/CNPJ antes de gerar o Pix | `save_contact` valida NIF/BI; `emit_document` só emite com cliente e linhas válidas |
| `create_checkout` + Pix Mercado Pago | `create_document` → `emit_document`; o "pagamento" é `register_payment` com lançamento contabilístico |
| `check_order`: nunca confirmar pagamento sem a API | **Confirmação em 2 passos no código** (ver abaixo): nada que escreve ou contacta clientes executa sem confirmação do utilizador |
| Expiry watcher (pedido expira em 5 min) | `scheduler.js`: retrato diário de KPIs, cobrança horária, alertas Altos enviados à direcção |
| Só leitura do catálogo | RBAC de escrita por perfil (`Perms` do original) aplicado no servidor, não só no prompt |
| `show_products` envia fotos | cartões de documento e de painel |
| Webhook Mercado Pago | página pública `/d/<token>` do documento (token assinado com tenant) |

### Confirmação em 2 passos
`emit_document`, `cancel_document`, `register_payment`, `send_notification`, `run_collections`, `post_entry`, `reverse_entry`, `advance/lose_opportunity`, `decide` e
`set_settings` respondem na 1.ª chamada com `confirmacao_necessaria` + resumo do efeito (totais, mora, notificações que seriam enviadas). Só executam se a
**mesma chamada, com os mesmos argumentos, se repetir numa mensagem posterior do utilizador** (`guard` em `src/agent.js`). Alterar um argumento volta a pedir
confirmação; repetir na mesma mensagem não conta. Os rascunhos não precisam de confirmação (não têm efeito fiscal).

## Estrutura
- `src/agent.js`: persona, regras no prompt e ferramentas (Gemini), RBAC, confirmação em 2 passos
- `src/rules.js`: regras puras (cálculo fiscal, mora, hash, prazos, NIF, risco de projecto, pontuações CRM, permissões)
- `src/billing.js`: rascunho, emissão, recebimentos, anulação por NC, conformidade · `src/accounting.js`: razão e relatórios
- `src/notify.js`: mensagens, rotina de cobrança, ligação pública assinada · `src/crm.js`: CRM, decisões, memória, projectos
- `src/analytics.js`: KPIs, comparação e alertas · `src/masterdata.js`: clientes, artigos, dados fiscais da empresa
- `src/db.js`: SQLite (`users`, `docs` por `kind`+`tenant_id`, `counters`, `settings`, `sessions`) · `src/store.js`: sessões em memória + persistência
- `src/whatsapp.js` + `src/wa-api.js`: webhook da Meta e envio · `src/scheduler.js`: rotinas · `src/server.js`: HTTP · `src/seed.js`: dados de demonstração
- `public/index.html`: simulador de WhatsApp · `test/`: testes (`node --test`)

## WhatsApp real
Preencha `WA_TOKEN`, `WA_PHONE_NUMBER_ID`, `WA_VERIFY_TOKEN`, `WA_APP_SECRET` e `PUBLIC_URL` (túnel). O webhook `/webhook/whatsapp` recusa pedidos
sem assinatura válida. Os números dos utilizadores têm de existir em `users` (formato `244923000001`); sem isso o Mark Suite não responde com dados.
Os lembretes aos **clientes** do ERP só saem de verdade com WhatsApp configurado; sem ele ficam SIMULADOS. Fora da janela de 24 h da Meta, mensagens iniciadas
pela empresa exigem *templates* aprovados (o ERP original usa `WHATSAPP_TPL_*`; aqui o envio é texto livre, adequado ao protótipo).

## Limitações conhecidas
- Protótipo: dados em SQLite local, sem login além do número de WhatsApp (em produção, confirmar o número por código/convite).
- O isolamento por tenant está nas consultas (`tenant_id`) e testado, mas não há UI de registo de empresas.
- A validação de NIF/BI é de **formato** (sem dígito de controlo público); a conformidade AGT não está certificada.
- Não foi testado contra o Gemini real nesta sessão (sem chave); a camada de ferramentas e as regras estão cobertas por testes sem modelo.
