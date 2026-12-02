const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');
(async () => {
const db = new PGlite();
await db.exec(`
create role anon; create role authenticated; create role service_role bypassrls;
create table products(id uuid primary key,name text,price numeric,stock integer,active boolean);
create table orders(id uuid primary key default gen_random_uuid(), order_number bigint, customer_name text,
 customer_email text,customer_phone text,customer_cpf text,shipping_zip text,shipping_street text,
 shipping_number text,shipping_complement text,shipping_neighborhood text,shipping_city text,
 shipping_state text,shipping_company text,shipping_service text,shipping_price numeric,subtotal numeric,
 total numeric,payment_method text,payment_status text,order_status text,payment_expires_at timestamptz,
 cancelled_at timestamptz,cancellation_reason text);
create table order_items(order_id uuid,product_id uuid,product_name text,quantity int,unit_price numeric,line_total numeric);
create table order_status_history(order_id uuid,previous_status text,new_status text,notes text);
grant select,insert,update on all tables in schema public to service_role;
`);
for (const path of [
'sql/2026-11-07-stock-reservations.sql','sql/2026-11-07-create-order-transaction.sql',
'supabase/migrations/20261112_mp_payment_reconciliation.sql',
'supabase/migrations/20261114_protect_mp_linked_order_cancellation.sql',
'supabase/migrations/20261202_public_checkout.sql']) await db.exec(readFileSync(path,'utf8'));
const first = '00000000-0000-4000-8000-000000000001', other = '00000000-0000-4000-8000-000000000002';
await db.query("insert into products values ($1,'Produto',12.50,4,true),($2,'Outro',10,1,true)",[first,other]);
await db.exec('set role service_role');
const customer = {name:'Pessoa Teste',email:'teste@example.com',phone:'11912345678',cpf:'52998224725'};
const shipping = {zip:'18076070',street:'Rua X',number:'1',neighborhood:'Bairro',city:'Sorocaba',state:'SP',company:'A combinar',service:'Entrega a combinar',validated_price:0};
const hash = n => n.toString(16).padStart(64,'0');
const key = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const rows = async (sql, params) => (await db.query(sql,params)).rows;
const one = async (sql, params) => Object.values((await rows(sql,params))[0])[0];
const items = (product_id, quantity) => [{product_id,quantity}];
const submit = (n,c=customer,i=items(first,1),sub=12.5,t=n) => one(
 'select submit_public_checkout($1,$2,$3,$4,$5,$6,$7)',[key(n),hash(n),c,i,shipping,sub,hash(t)]);
assert.equal(await one('select submit_public_checkout($1,$2)',[key(1),hash(1)]),null);
const order = await submit(1);
assert.equal(order.total,12.5);
assert.equal(order.order_id,undefined);
assert.ok(Math.abs(Date.parse(order.payment_expires_at)-Date.now()-1800000)<10000);
assert.deepEqual(await Promise.all([submit(1),submit(1)]),[order,order]);
assert.deepEqual(await one('select submit_public_checkout($1,$2)',[key(1),hash(2)]),{status:'conflict'});
assert.deepEqual(await submit(2),{status:'limited'});
const different = {...customer,cpf:'12345678900'};
assert.deepEqual(await submit(2,different,items(first,1),12.5,1),{status:'challenge_used'});
await assert.rejects(submit(2,different,items(first,1),13),/Subtotal alterado/);
assert.equal(await one('select stock from products where id=$1',[first]),3);
assert.equal(await one('select count(*)::int from orders'),1);
const lastUnit = await submit(3,different,items(other,1),10);
assert.equal(lastUnit.total,10);
await assert.rejects(submit(4,{...different,cpf:'88888888888'},items(other,1),10),/indisponível/);
const mp = await one("select create_store_order($1,$2,$3,'mercado_pago')",[customer,items(first,1),shipping]);
await db.query("insert into mp_order_links values ($1,'mp-1','ref',1250,'test')",[mp.order_id]);
await db.query('update orders set payment_expires_at=now()-interval \'1 hour\' where id=$1',[mp.order_id]);
await db.query("update orders set payment_expires_at=now()-interval '1 minute' where order_number=$1",[order.order_number]);
assert.equal(await one('select expire_unpaid_store_orders(1)'),1);
assert.equal(await one('select expire_unpaid_store_orders(1)'),0);
assert.equal(await one("select order_status from orders where id=$1",[mp.order_id]),'pending_payment');
assert.equal(await one('select stock from products where id=$1',[first]),3);
assert.equal(await one("select confirm_verified_mp_payment($1,'mp-1','ref',1250,'test')",[mp.order_id]),true);
assert.equal(await one("select confirm_verified_mp_payment($1,'mp-1','ref',1250,'test')",[mp.order_id]),false);
for (const role of ['anon','authenticated']) {
 await db.exec('reset role; set role '+role);
 await assert.rejects(one('select submit_public_checkout($1,$2)',[key(1),hash(1)]),/permission denied/);
 await assert.rejects(one('select count(*) from public_checkout_requests'),/permission denied/);
}
await db.close();
console.log('OK: idempotência, conflito, limites, reutilização de desafio, rollback, saldo, expiração, conciliação e permissões');
})().catch(error=>{ console.error(error); process.exitCode=1; });
