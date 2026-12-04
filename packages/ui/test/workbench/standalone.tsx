import { createRoot } from 'react-dom/client';
import { WorkbenchGallery } from './gallery';

const target = document.getElementById('root');
if (!target) throw Error('Missing gallery root');
createRoot(target).render(
  <WorkbenchGallery
    toggleTheme={() => document.body.toggleAttribute('data-ds-dark-theme')}
  />,
);
