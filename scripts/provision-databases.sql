-- Creates the three empty databases and grants the deployment account access to all
-- three. Table structure is NOT defined here: it comes solely from
-- packages/api-server/src/schema.ts via pnpm db:plan / db:sync.
-- Run once per server, as a MySQL account that may create databases and grant privileges.
-- Change @app_user / @app_host to the account the service actually connects with.

SET @app_user = 'croom';
SET @app_host = '%';

CREATE DATABASE IF NOT EXISTS qzx_croom CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE IF NOT EXISTS qzx_croom_keys CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE IF NOT EXISTS qzx_croom_audit CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

SET @grant_keys = CONCAT('GRANT ALL PRIVILEGES ON qzx_croom_keys.* TO ''', @app_user, '''@''', @app_host, '''');
SET @grant_audit = CONCAT('GRANT ALL PRIVILEGES ON qzx_croom_audit.* TO ''', @app_user, '''@''', @app_host, '''');
SET @grant_business = CONCAT('GRANT ALL PRIVILEGES ON qzx_croom.* TO ''', @app_user, '''@''', @app_host, '''');

PREPARE grant_keys FROM @grant_keys; EXECUTE grant_keys; DEALLOCATE PREPARE grant_keys;
PREPARE grant_audit FROM @grant_audit; EXECUTE grant_audit; DEALLOCATE PREPARE grant_audit;
PREPARE grant_business FROM @grant_business; EXECUTE grant_business; DEALLOCATE PREPARE grant_business;
FLUSH PRIVILEGES;
