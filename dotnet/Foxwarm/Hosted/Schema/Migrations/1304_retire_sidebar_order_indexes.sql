-- reader-floor: 1
-- The Sidebar's saved manual order is retired: tree Sidebar views order by activity only.
-- Its indexes go; the sidebar_order column stays and is neither read nor written.
DROP INDEX IF EXISTS idx_session_catalog_root_default;
DROP INDEX IF EXISTS idx_session_catalog_parent_default;
DROP INDEX IF EXISTS idx_session_catalog_parent_agent_default;
DROP INDEX IF EXISTS idx_session_catalog_root_activity_default;
DROP INDEX IF EXISTS idx_session_catalog_parent_activity_default;
DROP INDEX IF EXISTS idx_session_catalog_agent_root_activity_default;
DROP INDEX IF EXISTS idx_session_catalog_node_root_activity_default;
