import React from 'react';
import { MessagesSquare, MessageSquare, Code2, Layers, Laptop } from 'lucide-react';

export default function BottomTabs({
  activeTab,
  onSelectTab,
  runningCount = 0,
  hubBadgeCount = 0,
  hostAlert = false,
}) {
  const tabs = [
    {
      id: 'chats',
      label: 'Chats',
      Icon: MessagesSquare,
      badge: runningCount > 0 ? runningCount : 0,
      badgeTone: 'cyan',
    },
    {
      id: 'chat',
      label: 'Chat',
      Icon: MessageSquare,
      badge: 0,
    },
    {
      id: 'code',
      label: 'Code',
      Icon: Code2,
      badge: 0,
    },
    {
      id: 'hub',
      label: 'Hub',
      Icon: Layers,
      badge: hubBadgeCount > 0 ? hubBadgeCount : 0,
      badgeTone: 'indigo',
    },
    {
      id: 'host',
      label: 'Host',
      Icon: Laptop,
      badge: hostAlert ? 1 : 0,
      badgeTone: 'amber',
    },
  ];

  return (
    <nav className="bottom-tabs" role="tablist" aria-label="Primary navigation">
      {tabs.map(({ id, label, Icon, badge, badgeTone }) => {
        const isActive = activeTab === id;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={`bottom-tab ${isActive ? 'is-active' : ''}`}
            onClick={() => onSelectTab(id)}
          >
            <span className="bottom-tab-icon-wrap">
              <Icon size={19} />
              {badge > 0 && (
                <span className={`bottom-tab-badge badge-${badgeTone || 'cyan'}`}>
                  {badge > 99 ? '99+' : badge}
                </span>
              )}
            </span>
            <span className="bottom-tab-label">{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
