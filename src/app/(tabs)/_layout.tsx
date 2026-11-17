import { Ionicons } from "@expo/vector-icons";
import { Tabs } from "expo-router";

export default function TabsLayout() {
  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: "#141820" },
        headerTintColor: "#f0f4f8",
        tabBarStyle: {
          backgroundColor: "#141820",
          borderTopColor: "#232a36",
        },
        tabBarActiveTintColor: "#4ea1ff",
        tabBarInactiveTintColor: "#7e8a9a",
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: "Устройство",
          tabBarIcon: ({ focused, size }) => (
            <Ionicons
              name="folder-open-outline"
              size={size}
              color={focused ? "#4ea1ff" : "#7e8a9a"}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="cloud"
        options={{
          title: "Облако",
          tabBarIcon: ({ focused, size }) => (
            <Ionicons
              name="cloud-outline"
              size={size}
              color={focused ? "#4ea1ff" : "#7e8a9a"}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: "Настройки",
          tabBarIcon: ({ focused, size }) => (
            <Ionicons
              name="settings-outline"
              size={size}
              color={focused ? "#4ea1ff" : "#7e8a9a"}
            />
          ),
        }}
      />
    </Tabs>
  );
}
