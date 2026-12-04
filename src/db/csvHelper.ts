//csvHelper.ts
export function convertToCSV(data: any[], headers: { key: string, label: string }[]): string {
  // BOM-маркер для корректного отображения кириллицы в Excel
  const BOM = '\uFEFF';
  
  // Формируем заголовок
  const headerRow = headers.map(h => `"${h.label}"`).join(';');
  
  // Формируем строки данных
  const dataRows = data.map(row => {
    return headers.map(h => {
      let val = row[h.key];
      if (val === null || val === undefined) val = '';
      // Заменяем кавычки на удвоенные (стандарт CSV) и оборачиваем в кавычки
      val = String(val).replace(/"/g, '""');
      return `"${val}"`;
    }).join(';');
  });

  return BOM + [headerRow, ...dataRows].join('\r\n');
}