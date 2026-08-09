-- 069: 用户角色升级为 SUPER_ADMIN / ADMIN，ljc 升为最高权限
-- 执行顺序：在 068AddUserIdIsolation.sql 之后

-- 1. 扩枚举（先加入 SUPER_ADMIN，保留旧值以便迁移）
ALTER TABLE users MODIFY COLUMN role ENUM('ADMIN', 'USER', 'SUPER_ADMIN') NOT NULL DEFAULT 'ADMIN' COMMENT '角色';

-- 2. 数据迁移：ljc → SUPER_ADMIN；原 USER → ADMIN
UPDATE users SET role = 'SUPER_ADMIN' WHERE username = 'ljc';
UPDATE users SET role = 'ADMIN' WHERE role = 'USER';

-- 3. 若不存在 ljc，则种子创建（密码: ljc123）
INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
SELECT UUID(), 'ljc', '$2a$10$XXebcmpNLiq4vqP8J5H3W.gHlkKk80PybqnfKRD7wK5NzJEb6HiAK', '正式使用', 'SUPER_ADMIN', NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = 'ljc');

-- 4. 收窄枚举为两角色
ALTER TABLE users MODIFY COLUMN role ENUM('SUPER_ADMIN', 'ADMIN') NOT NULL DEFAULT 'ADMIN' COMMENT '角色：SUPER_ADMIN可建号，ADMIN可测业务不可建号';
