export type SettingsKey =
  | 'admin_password_hash'
  | 'github_pat'
  | 'platform_domain'
  | 'server_name'
  | 'port_range_start'
  | 'port_range_end'
  | 'encryption_key_id'
  | 'setup_completed'
  | 'session_secret'
  | 'backup_s3_endpoint'
  | 'backup_s3_region'
  | 'backup_s3_bucket'
  | 'backup_s3_access_key'
  | 'backup_s3_secret_key'
  | 'backup_passphrase'
  | 'panel_ip_whitelist';

export interface Settings {
  key: SettingsKey;
  value: string;
  isEncrypted: boolean;
  updatedAt: string;
}
