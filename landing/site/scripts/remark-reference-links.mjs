import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const docsPath = fileURLToPath(new URL('../../../docs/', import.meta.url)).replace(/\/$/, '');
const repository = 'https://github.com/ARTFROST1/FreimDeploy/blob/main/';

/** Render GitHub-relative links inside the hosted reference. */
export function remarkReferenceLinks({ base }) {
  return (tree, file) => {
    if (!file.path || dirname(file.path) !== docsPath) return;
    if (tree.children[0]?.type === 'heading' && tree.children[0].depth === 1) {
      tree.children.shift();
    }

    function rewrite(node) {
      if (node.type === 'link' || node.type === 'definition') {
        const [path, anchor] = node.url.split('#', 2);
        const fragment = anchor ? `#${anchor}` : '';
        if (path.startsWith('../')) {
          node.url = `${repository}${path.slice(3)}${fragment}`;
        } else if (path === 'README.ru.md') {
          node.url = `${base}/docs/${fragment}`;
        } else if (path === 'README.md') {
          node.url = `${base}/en/docs/${fragment}`;
        } else if (/^[a-z0-9-]+\.md$/.test(path)) {
          node.url = `${base}/en/docs/${path.slice(0, -3)}/${fragment}`;
        }
      }
      node.children?.forEach(rewrite);
    }
    rewrite(tree);
  };
}
