interface ZbcConfig {
  project: string
  environments: string[]
  /**
   * The project's Key Broker (`zbc add key-broker`). When set, the CLI asks it
   * to open a secrets.yaml and reads no age key from this machine, unless one
   * is named in the environment (`SOPS_AGE_KEY`, `SOPS_AGE_KEY_FILE`).
   */
  keyBroker?: {
    /** Where it answers, e.g. `https://keys.example.com`. */
    url: string
    /** The audience a GitHub Actions token is minted for. Default: the URL's origin. */
    audience?: string
  }
}

export function defineConfig(config: ZbcConfig): ZbcConfig {
  return config
}
