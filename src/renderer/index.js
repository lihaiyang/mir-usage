import UsageWorkbench from './components/UsageWorkbench.vue';
import { setPluginContext } from './api';
import './styles.css';

export function activate(ctx) {
  setPluginContext(ctx);

  ctx.panels.registerGlobal({
    id: 'mir-usage',
    label: 'Usage',
    subtitle: '用量与成本',
    icon: '📊',
    order: 47,
    component: UsageWorkbench
  });

  if (ctx.commands?.register) {
    ctx.commands.register({
      id: 'mir-usage:open',
      label: '用量: 打开用量与成本面板',
      run: () => {
        ctx.panels.activateGlobal('mir-usage');
      }
    });
  }

  ctx.logger?.info?.('mir-usage renderer plugin activated');
}

export function deactivate() {
  setPluginContext(null);
}
