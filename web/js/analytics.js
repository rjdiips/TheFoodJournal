/* Vercel Web Analytics initialization
   This module loads and initializes Vercel Analytics for page view tracking.
   It's imported by both the Food Journal and NutriParse pages. */

/**
 * Initializes Vercel Web Analytics
 * Uses the inject method from @vercel/analytics via CDN
 */
export function initAnalytics() {
  // Load the analytics script from CDN
  // @ts-ignore - vaInitialized is added dynamically
  if (typeof window !== 'undefined' && !window.vaInitialized) {
    // Set up the analytics queue
    // @ts-ignore - va and vaq are Vercel Analytics globals
    window.va = window.va || function () { 
      // @ts-ignore - vaq is part of the Vercel Analytics queue
      (window.vaq = window.vaq || []).push(arguments); 
    };
    
    // Load the analytics script
    const script = document.createElement('script');
    script.src = 'https://cdn.vercel-insights.com/v1/script.js';
    script.defer = true;
    
    // Mark as initialized
    script.onload = () => {
      // @ts-ignore - vaInitialized is added dynamically
      window.vaInitialized = true;
    };
    
    // Add script to document
    document.head.appendChild(script);
  }
}

// Auto-initialize when module loads
initAnalytics();
