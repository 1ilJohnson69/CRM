-- Branch managers run their own branch, not the business: plan prices, staff logins and message
-- templates move to the owner. (The routes also refuse these to anyone without every branch, so a
-- role edited later can't hand them back.)
DELETE FROM role_permissions rp
 USING roles r
 WHERE rp.role_id = r.id AND r.key = 'branch_manager' AND r.is_system
   AND rp.permission_key IN ('plans.manage', 'staff.manage', 'templates.manage');
