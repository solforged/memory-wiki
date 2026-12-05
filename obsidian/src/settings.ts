import { PluginSettingTab, Setting, type App } from "obsidian";
import type FastFrontmatterTitlePlugin from "./main";
import type { FastTitleSettings, InlineTitleEditMode } from "./types";

const SURFACE_ITEMS: Array<{
  key: keyof FastTitleSettings["surfaces"];
  name: string;
  desc: string;
}> = [
  { key: "explorer", name: "File Explorer", desc: "Display frontmatter titles in the file tree." },
  { key: "explorerSort", name: "File Explorer alphabetical sort", desc: "Sort files alphabetically by displayed frontmatter title." },
  { key: "tabs", name: "Tabs", desc: "Show frontmatter titles in tab headers (including deferred tabs)." },
  { key: "viewHeader", name: "View header", desc: "Show frontmatter title in the pane header bar." },
  { key: "inlineTitle", name: "Inline title", desc: "Show frontmatter title in the note inline title." },
  { key: "windowTitle", name: "Window title", desc: "Show frontmatter title in the OS window title bar." },
  { key: "quickSwitcher", name: "Quick Switcher", desc: "Search and display frontmatter titles in Quick Switcher." },
  { key: "linkSuggest", name: "Link autocomplete ([[)", desc: "Include frontmatter titles in editor link suggestions." },
  { key: "search", name: "Search results", desc: "Show frontmatter titles in Global Search and embedded queries." },
  { key: "backlinks", name: "Backlinks", desc: "Show frontmatter titles in Backlinks and Unlinked Mentions." },
  { key: "outgoingLinks", name: "Outgoing links", desc: "Show frontmatter titles in the Outgoing Links pane." },
  { key: "bookmarks", name: "Bookmarks", desc: "Show frontmatter titles in Bookmarks and bookmark modals." },
  { key: "graph", name: "Graph & Local Graph", desc: "Show frontmatter titles on graph nodes." },
  { key: "canvas", name: "Canvas", desc: "Show frontmatter titles on Canvas file card labels." },
  { key: "readingLinks", name: "Links (Reading View)", desc: "Align unaliased internal links in Reading View without modifying files." },
  { key: "livePreviewLinks", name: "Links (Live Preview)", desc: "Align unaliased internal links in Live Preview without modifying files." },
];

export class FastTitleSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: FastFrontmatterTitlePlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Frontmatter keys")
      .setDesc("Comma-separated frontmatter properties checked in order (supports dot paths like meta.title).")
      .addText((text) =>
        text
          .setPlaceholder("title")
          .setValue(this.plugin.settings.propertyKeys.join(", "))
          .onChange(async (value) => {
            const keys = value
              .split(",")
              .map((k) => k.trim())
              .filter(Boolean);
            this.plugin.settings.propertyKeys = keys.length > 0 ? keys : ["title"];
            await this.plugin.applySettingsChange(true);
          })
      );

    new Setting(containerEl)
      .setName("Fallback to first H1 heading")
      .setDesc("Use the first level-1 heading when no configured frontmatter key is present.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.fallbackToH1)
          .onChange(async (value) => {
            this.plugin.settings.fallbackToH1 = value;
            await this.plugin.applySettingsChange(true);
          })
      );

    new Setting(containerEl)
      .setName("Folder note filename")
      .setDesc("Optional index note inside a folder (e.g. index.md) whose title labels the folder.")
      .addText((text) =>
        text
          .setPlaceholder("index.md")
          .setValue(this.plugin.settings.folderNoteFilename)
          .onChange(async (value) => {
            this.plugin.settings.folderNoteFilename = value.trim();
            await this.plugin.applySettingsChange(true);
          })
      );

    new Setting(containerEl)
      .setName("Inline & header title click behavior")
      .setDesc("Choose whether editing the inline/header title renames the filename on disk or edits the frontmatter property.")
      .addDropdown((dd) =>
        dd
          .addOption("filename", "Rename file (swap to filename on focus)")
          .addOption("frontmatter", "Edit frontmatter title property")
          .setValue(this.plugin.settings.inlineTitleEditMode)
          .onChange(async (value) => {
            this.plugin.settings.inlineTitleEditMode = value as InlineTitleEditMode;
            await this.plugin.applySettingsChange(false);
          })
      );

    new Setting(containerEl).setName("UI surfaces").setHeading();

    for (const item of SURFACE_ITEMS) {
      new Setting(containerEl)
        .setName(item.name)
        .setDesc(item.desc)
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.surfaces[item.key])
            .onChange(async (value) => {
              this.plugin.settings.surfaces[item.key] = value;
              await this.plugin.applySettingsChange(false);
            })
        );
    }
  }
}
