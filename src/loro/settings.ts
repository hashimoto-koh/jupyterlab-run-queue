/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 * Distributed under the terms of the Modified BSD License.
 */

import { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { Notification } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import { ISettingRegistry } from '@jupyterlab/settingregistry';

/** The server chooses a single store at startup, shared by all its editors. */
export const saveSettings: JupyterFrontEndPlugin<void> = {
  id: 'jupyterlab-run-queue:settings',
  autoStart: true,
  requires: [ISettingRegistry],
  activate: async (app, registry: ISettingRegistry) => {
    const active = PageConfig.getOption('runQueueLoroSaveMode');
    const fallback = PageConfig.getOption('runQueueLoroDefaultSaveMode');
    if (!active || !fallback) {
      return;
    }
    const settings = await registry.load(saveSettings.id);
    let notice: string | undefined;
    const update = () => {
      const choice = settings.get('saveMode').composite;
      const next = choice === 'server' ? fallback : choice;
      if (notice) {
        Notification.dismiss(notice);
        notice = undefined;
      }
      if (next !== active) {
        const current = active === 'manual' ? 'Manual save' : 'Server autosave';
        const pending = next === 'manual' ? 'Manual save' : 'Server autosave';
        notice = Notification.info(
          `Run Queue is using ${current}. Restart Jupyter Server to apply ${pending}.`,
          { autoClose: false }
        );
      }
    };
    settings.changed.connect(update);
    update();
  }
};
