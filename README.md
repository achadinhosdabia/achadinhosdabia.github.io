# .github.io

## Homologação do checkout público

O checkout público reserva estoque por 30 minutos e encaminha o cliente ao WhatsApp
para combinar o pagamento via PIX direto com a loja. O fluxo usa Melhor Envio para
frete cotado e valida o CEP pelo ViaCEP antes de permitir entrega a combinar em
Sorocaba/SP. O modo administrativo tem a própria chave de ativação.

1. Use um projeto Supabase de homologação. Execute
   `supabase/tests/preflight_order_migrations.sql` no SQL Editor, verifique as
   fundações de pedidos e estoque e confirme que
   `20261114_protect_mp_linked_order_cancellation.sql` foi aplicada.
   Aplique `supabase/migrations/20261202_public_checkout.sql` pelo fluxo já usado
   no projeto. Confira no banco que visitantes não leem pedidos, itens, reservas
   ou dados do checkout e não executam o RPC `submit_public_checkout`.
2. Mantenha `PUBLIC_CHECKOUT_ENABLED=false` nos segredos das Edge Functions.
   Configure `CHECKOUT_INTERNAL_SECRET` com pelo menos 32 caracteres e cadastre
   `PUBLIC_CHECKOUT_TURNSTILE_SECRET` no Supabase. Cadastre os hosts permitidos
   no widget Turnstile. O teste local usa `http://localhost:8000`; ajuste a URL
   e a chave publicável do Supabase no `config.js` da cópia de homologação.
   A chave pública do widget fica em
   `publicCheckoutTurnstileSiteKey` no `config.js`. Confira também o WhatsApp
   comercial nas configurações da loja.
3. Publique somente as funções alteradas no projeto de homologação. As quatro
   aceitam chamada pública com a chave publicável e usam suas próprias verificações.
   O caminho administrativo continua exigindo sessão Auth e inclusão em `admins`.

   ```powershell
   $stagingRef = 'REF_DO_PROJETO_DE_HOMOLOGACAO'
   foreach ($fn in 'checkout-preview','quote-shipping','checkout-validate','checkout-create-order') {
     supabase functions deploy $fn --project-ref $stagingRef --no-verify-jwt
     if ($LASTEXITCODE -ne 0) { throw "Falha ao publicar $fn" }
   }
   ```

4. Confirme a resposta HTTP 503 da criação pública com a flag desligada e o
   funcionamento da prévia, da cotação e da simulação. Depois, habilite
   `PUBLIC_CHECKOUT_ENABLED` e `publicCheckoutEnabled` apenas em homologação.
   Teste cotação do Melhor Envio, CEP fora de Sorocaba com frete a combinar,
   valores alterados, repetição de envio, dois clientes disputando a última
   unidade e retorno do estoque após expiração. Confirme que o agendamento de
   `expire_unpaid_store_orders(integer)` está ativo antes de abrir reservas.
5. Antes de liberar qualquer cobrança pública do Mercado Pago, valide assinatura
   e reenvios do webhook, valores e vínculo da cobrança, confirmação idempotente,
   conciliação após expiração e recuperação se a cobrança for criada no provedor
   antes de o vínculo local ser gravado. A homologação atual usa webhook de teste
   e mantém pedidos vinculados fora do cancelamento automático.

O teste local `supabase/tests/public_checkout.cjs` usa Node.js e
`@electric-sql/pglite` com um banco descartável e dados fictícios. Execute-o
da raiz do repositório, com o pacote disponível no caminho de módulos do Node.
