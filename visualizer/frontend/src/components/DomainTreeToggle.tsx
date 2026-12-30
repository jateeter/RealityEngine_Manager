import React from 'react';
import './DomainTreeToggle.css';

export interface DomainTreeToggleProps {
  isVisible: boolean;
  controlsId: string;
  onToggle: () => void;
  className?: string;
}

/**
 * Toolbar hide/unhide button placed beside `expand all` / `collapse all`
 * in every view that hosts the domain tree navigator (Manager#493).
 */
export const DomainTreeToggleButton = React.forwardRef<HTMLButtonElement, DomainTreeToggleProps>(
  function DomainTreeToggleButton({ isVisible, controlsId, onToggle, className }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        className={`domain-tree-toggle-btn${isVisible ? '' : ' is-collapsed'}${className ? ` ${className}` : ''}`}
        aria-expanded={isVisible}
        aria-controls={controlsId}
        aria-label={isVisible ? 'Hide domain tree navigator' : 'Show domain tree navigator'}
        title={isVisible ? 'Hide domain tree (Ctrl/Cmd+B)' : 'Show domain tree (Ctrl/Cmd+B)'}
        data-testid="domain-tree-toggle"
        onClick={onToggle}
      >
        <span className="domain-tree-toggle-icon" aria-hidden="true">
          {isVisible ? '◂' : '▸'}
        </span>
        <span>{isVisible ? 'hide tree' : 'show tree'}</span>
      </button>
    );
  },
);

export interface DomainTreeEdgeTabProps {
  isVisible: boolean;
  controlsId: string;
  onShow: () => void;
  className?: string;
}

/**
 * Slim reachable edge tab mounted at the left edge of the visualization pane
 * while the domain tree navigator is hidden (Manager#493).
 */
export const DomainTreeEdgeTab = React.forwardRef<HTMLButtonElement, DomainTreeEdgeTabProps>(
  function DomainTreeEdgeTab({ isVisible, controlsId, onShow, className }, ref) {
    if (isVisible) return null;
    return (
      <button
        ref={ref}
        type="button"
        className={`domain-tree-edge-tab${className ? ` ${className}` : ''}`}
        aria-expanded={false}
        aria-controls={controlsId}
        aria-label="Show domain tree navigator"
        title="Show domain tree (Ctrl/Cmd+B)"
        data-testid="domain-tree-edge-tab"
        onClick={onShow}
      >
        <span className="domain-tree-edge-tab-icon" aria-hidden="true">▸</span>
        <span className="domain-tree-edge-tab-label">tree</span>
      </button>
    );
  },
);
