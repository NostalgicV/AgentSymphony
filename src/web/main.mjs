import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { configureBridge } from './bridge.mjs';
import { installStyle } from './app.mjs';
import { WorkbenchShell } from './workbench.mjs';
import './theme.css';

const h = React.createElement;
const token = document.querySelector('meta[name="epoch-token"]')?.content;
if (!token || token === '__EPOCH_WORKBENCH_TOKEN__') {
  document.body.textContent = '请通过本地工作台服务或桌面端打开。';
  throw new Error('Missing workbench token');
}
try {
  if (localStorage.getItem('wb-theme') === 'dark') {
    document.documentElement.classList.add('dark');
  }
} catch {}
configureBridge({ token });
installStyle();
createRoot(document.getElementById('root')).render(h(WorkbenchShell));
