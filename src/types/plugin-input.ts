import { StaticDecode, Type as T } from "@sinclair/typebox";

export const pluginSettingsSchema = T.Object(
  {
    /**
     * List of config file paths to protect (relative to repo root).
     * Defaults to common UbiquityOS config file locations.
     */
    protectedConfigPaths: T.Optional(
      T.Array(T.String(), {
        default: [".ubiquity-os.config.yml", ".ubiquity-os.config.yaml", "ubiquity-os.config.yml", "ubiquity-os.config.yaml", ".github/ubiquity-os.config.yml", ".github/ubiquity-os.config.yaml"],
      })
    ),
    /**
     * Roles that are allowed to modify config files.
     * Defaults to admin and billing_manager.
     */
    allowedRoles: T.Optional(
      T.Array(T.String(), {
        default: ["admin", "billing_manager"],
      })
    ),
  },
  { default: {} }
);

export type PluginSettings = StaticDecode<typeof pluginSettingsSchema>;
