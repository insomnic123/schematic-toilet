// The HTML shell every page is rendered inside. It loads the global stylesheet and sets the
// browser tab title and description.
import type { Metadata } from 'next';
import './globals.css';

// Tab title and page description.
export const metadata: Metadata = {
  title: 'Schematic Toilet',
  description: 'Get it like skibidi but ohio but rizz.',
};

/** Wraps the page in <html> and <body>. */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
