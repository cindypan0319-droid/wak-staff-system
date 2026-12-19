-- Emergency freeze only. Keeps the latest approved address working in the new app.
-- No business records or network history are removed. Do not revert the app to
-- its old hardcoded address unless that address is still controlled by the store.
begin;
revoke execute on function public.wak_request_store_network(uuid,inet),
  public.wak_review_store_network(uuid,text,uuid) from service_role;
notify pgrst, 'reload schema';
commit;

-- To re-enable changes, wait at least 15 minutes for outstanding codes to expire,
-- then run the following GRANT separately and re-run the read-only verification:
-- grant execute on function public.wak_request_store_network(uuid,inet),
--   public.wak_review_store_network(uuid,text,uuid) to service_role;
