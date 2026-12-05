-- CloseChat business identity schema. Apply only after review against an isolated database backup.
-- Every table uses InnoDB. No migration runs from application startup or HTTP requests.
CREATE TABLE IF NOT EXISTS users (
  account_id BINARY(16) NOT NULL,
  username VARCHAR(39) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  nickname VARCHAR(48) NOT NULL,
  bio VARCHAR(280) NOT NULL DEFAULT '',
  avatar_base64 MEDIUMTEXT NULL,
  joined_at DATETIME(3) NOT NULL,
  status ENUM('active', 'suspended', 'closed') NOT NULL DEFAULT 'active',
  profile_visibility ENUM('public', 'friends', 'self') NOT NULL DEFAULT 'friends',
  nickname_visibility ENUM('public', 'friends', 'self') NOT NULL DEFAULT 'friends',
  bio_visibility ENUM('public', 'friends', 'self') NOT NULL DEFAULT 'self',
  joined_at_visibility ENUM('public', 'friends', 'self') NOT NULL DEFAULT 'self',
  searchable BOOLEAN NOT NULL DEFAULT TRUE,
  shares_presence BOOLEAN NOT NULL DEFAULT FALSE,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id),
  UNIQUE KEY accounts_username_unique (username),
  KEY accounts_status_joined (status, joined_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS invitations (
  invitation_id BINARY(16) NOT NULL,
  code_digest BINARY(32) NOT NULL,
  max_uses INT UNSIGNED NOT NULL,
  used_count INT UNSIGNED NOT NULL DEFAULT 0,
  expires_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  created_by BINARY(16) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (invitation_id),
  UNIQUE KEY invitations_code_digest_unique (code_digest),
  KEY invitations_expiry (expires_at, revoked_at),
  CONSTRAINT invitations_remaining_check CHECK (max_uses > 0 AND used_count <= max_uses)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS account_credentials (
  account_id BINARY(16) NOT NULL,
  password_hash VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (account_id),
  CONSTRAINT account_credentials_user_fk FOREIGN KEY (account_id) REFERENCES users (account_id)
) ENGINE=InnoDB;
