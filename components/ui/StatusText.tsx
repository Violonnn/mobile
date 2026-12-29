import React, { useEffect, useRef } from 'react';
import { AccessibilityInfo, Platform, Text, type TextProps } from 'react-native';

/** Keep status text readable on screen and announce changes on each platform. */
export default function StatusText({ children, ...props }: Omit<TextProps, 'children'> & { children: string }) {
  const lastMessage = useRef('');
  useEffect(() => {
    if (Platform.OS === 'ios' && children && lastMessage.current !== children) {
      AccessibilityInfo.announceForAccessibility(children);
    }
    lastMessage.current = children;
  }, [children]);

  return (
    <Text {...props} accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
      role={Platform.OS === 'web' ? 'status' : undefined}>
      {children}
    </Text>
  );
}
