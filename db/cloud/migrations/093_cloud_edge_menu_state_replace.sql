-- A replaced point server no longer blocks catalog publication (owner 04.12.2026: a price
-- published in the back office must reach the register, the app and the kiosk).
--
-- edge_menu_state (047) keeps one row per branch, owned by the first edge that reported; reports
-- from another device are ignored, and publication needs the row of the branch's active edge
-- (EDGE_MENU_STATE_UNKNOWN). After «Заменить сервер точки» (089) or any other revocation the
-- old, revoked edge kept the row for ever, so every publication of the point was refused until
-- an operator deleted the row on the VPS (done by hand on 04.12.2026 for the first replacement).
--
-- Now the row of an edge is deleted when that edge is revoked, whatever path revokes it
-- (retire_point_server, the device registry, the operator tools). The new edge's next pull
-- inserts its own row with the menu it really serves, and the next publication is allocated
-- above it as before. The API role keeps its rights (no DELETE, no UPDATE of device_id): the
-- trigger function runs as the owner and touches only rows of the revoked device.
CREATE FUNCTION edge_menu_state_forget_revoked() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
BEGIN
 DELETE FROM edge_menu_state s WHERE s.device_id = NEW.id AND s.branch_id = NEW.branch_id;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION edge_menu_state_forget_revoked() FROM PUBLIC;
CREATE TRIGGER devices_revoked_forget_edge_menu_state AFTER UPDATE OF status ON devices
 FOR EACH ROW WHEN (NEW.status = 'revoked' AND OLD.status IS DISTINCT FROM 'revoked' AND NEW.kind = 'edge')
 EXECUTE FUNCTION edge_menu_state_forget_revoked();
-- Rows already left behind by revoked edges.
DELETE FROM edge_menu_state s USING devices d
 WHERE d.id = s.device_id AND d.branch_id = s.branch_id AND d.status = 'revoked';
