export type AuthConfig = {
  issuer: string;
  audience: string;
  accessSecret: string;
  jwksUrl?: string;
};
