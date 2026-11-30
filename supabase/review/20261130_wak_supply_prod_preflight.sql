-- READ ONLY. Run in the existing WAK Supabase project. Returns aggregate counts, no invoice details.
with rows as (
  select store_id, amount, tax,
    regexp_replace(lower(btrim(supplier_name)), '[[:space:]]+', ' ', 'g') as supplier_key,
    regexp_replace(lower(btrim(coalesce(invoice_number,''))), '[[:space:]-]+', '', 'g') as invoice_key
  from public.supplier_invoices
), identities as (
  select supplier_key, invoice_key, count(*) as n
  from rows
  where (store_id = 'MOOROOLBARK' or nullif(btrim(store_id),'') is null)
    and supplier_key <> '' and invoice_key not in ('','__setup_supplier_category__')
  group by supplier_key, invoice_key having count(*) > 1
)
select (select count(*) from rows where store_id = 'MOOROOLBARK') as mooroolbark_rows,
       (select count(*) from rows where nullif(btrim(store_id),'') is null) as unassigned_store,
       (select count(*) from rows where nullif(btrim(store_id),'') is not null and store_id <> 'MOOROOLBARK') as other_store_rows,
       (select count(*) from rows where invoice_key = '__setup_supplier_category__') as old_category_placeholders,
       (select count(*) from rows where invoice_key = '') as missing_invoice_number,
       (select count(*) from rows where tax is null) as missing_tax,
       (select count(*) from identities) as ambiguous_invoice_keys,
       (select public from storage.buckets where id = 'wak-supply-private-v1') as existing_bucket_public,
       to_regclass('public.wak_supply_store_state') as existing_supply_state,
       to_regclass('public.wak_supply_invoice_links') as existing_supply_links;
